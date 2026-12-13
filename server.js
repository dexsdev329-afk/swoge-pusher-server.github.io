'use strict';
/*
 * SWOGE Pusher — authoritative real-time game server.
 *   • one shared physics table (physics.js)
 *   • wallet-signature login, balances from Vault deposits (chain.js)
 *   • provably-fair coin values, winnings (game.js)
 *   • 20 Hz state broadcast over WebSocket to every client
 *   • auto withdrawals via backend-signed EIP-712 vouchers
 *
 * The client only RENDERS what the server sends and forwards taps — so every
 * player sees the exact same table, coins, and pile.
 */
const http = require('http');
const crypto = require('crypto');
const { ethers } = require('ethers');
const { WebSocketServer } = require('ws');
const cfg = require('./config');
const { Table } = require('./physics');
const { Game } = require('./game');
const { Chain } = require('./chain');
const { PokerRoom } = require('./poker_room');
const store = require('./store');
const fs = require('fs');
const zlib = require('zlib');
const tg = require('./telegram');
const sante = require('./sante');
const relay = require('./relay');
const profilpage = require('./profilpage');
const admin = require('./admin');
const session = require('./session');
const paris = require('./paris');
/* L'alimentation du calendrier des paris. Le module ne sort sur le reseau
   que si ODDS_API_KEY est posee — sans elle il le dit au demarrage et ne
   fait rien, le calendrier reste celui du depot. */
const parisImport = require('./paris_import');
/* Le journal des releves de prix deja payees (lot 1 de la cle 20K) : branche
   par paris_import ; ici, seulement la route admin qui en rend un jour brut. */
const prixJournal = require('./prix_journal');
/* Le carnet d'observation des sports a deux issues (lot 3, 10/10/2026) : le
   verrou lui passe le moneyline DraftKings qu'ESPN rend deja (0 credit, 0
   requete de plus). Il ne vend rien et ne decide rien. */
const prixObserve = require('./prix_observe');
/* Le direct en jeu sur les tres grosses equipes (lot 7, 11/10/2026) :
   OBSERVATION seulement, eteint par defaut (PARIS_EN_JEU vide). Il releve,
   ecrit un journal et calcule une porte ; rien de ce qui est vendu ne le lit. */
const parisEnJeu = require('./paris_en_jeu');
/* Le verrou d'heure reelle du tennis (11/10/2026) : eteint par defaut
   (PARIS_TENNIS_VERROU vide, aucune minuterie). `actif` pose l'etat et l'heure
   ESPN du tennis au second verrou (paris.poseHeuresReelles) toutes les 60 s. */
const tennisVerrou = require('./tennis_verrou');
const xPost = require('./x_post');
const tgCommandes = require('./tg_commandes');
let agentLife = null;   /* agentlife.js, pose au demarrage ; son etat est servi dans /ai/colonie */
let marcheContexte = null;   /* marche_contexte.js (22/10) : BTC/ETH horaires, observation seule ; vue sur /ai/marche et dans /ai/colonie */
const espn = require('./scores_espn');
const aiColonie = require('./ai_colonie');
const aiPerp = require('./ai_perp');
/* Les adresses qui ont la main sur le papier de la colonie (AI_OWNER). */
const proprietaireIA = (adr) => !!adr && String(cfg.AI_OWNER || '').toLowerCase().split(/[\s,;]+/)
  .filter(Boolean).indexOf(String(adr).toLowerCase()) >= 0;
/* Les adresses pour qui le PILOTE du navigateur est GRATUIT (PILOTE_GRATUIT, liste
   séparée par virgules) : leurs étapes passent « hors solde » — le coût réel est
   quand même mesuré, mais rien n'est réservé ni débité, et la porte « balance too
   low » ne s'applique pas. Le propriétaire (AI_OWNER) l'est toujours. Les bornes
   restent entières : 30 min, étapes max, budget. */
const piloteGratuit = (adr) => !!adr && (proprietaireIA(adr) ||
  String(process.env.PILOTE_GRATUIT || '').toLowerCase().split(/[\s,;]+/)
    .filter(Boolean).indexOf(String(adr).toLowerCase()) >= 0);
async function etatMiroirPour(ws) {
  return Object.assign({ type: 'miroirEtat', proprietaire: proprietaireIA(ws.addr) }, await miroir.etat(ws.addr));
}
/* L'etat de l'etage 2 PancakeSwap pour le proprietaire (jamais la cle). */
function etatPancakeReelPour(ws) {
  return Object.assign({ type: 'pancakeReelEtat', proprietaire: proprietaireIA(ws.addr) }, predictPancakeReel.etat(ws.addr));
}
const miroir = require('./miroir');

/* ---- IL VIT AU MODULE, PAS DANS LA REQUETE ----
 * Il etait declare dans le gestionnaire HTTP, c'est-a-dire reconstruit a
 * chaque visite : la releve remplissait un objet que la reponse suivante ne
 * voyait jamais. Rien ne cassait — la page recevait simplement un tableau
 * vide, indefiniment, pendant que le serveur interrogeait ESPN a chaque
 * requete. Un cache qui ne survit pas a l'appel qui le remplit n'est pas un
 * cache, c'est une fuite. */
/* ==================== LE DIRECT, EN CACHE ====================
 *
 * Les tableaux d'ESPN sont gratuits et sans quota, mais ils sont sur le
 * RESEAU : une route publique qui les attendrait ferait payer a chaque
 * visiteur la latence d'un tiers, et tomberait avec lui. On sert donc
 * TOUJOURS ce qu'on a en memoire, et on rafraichit a cote.
 *
 * Quarante-cinq secondes : un score bouge moins souvent que ca, et la route
 * est de toute facon mise en cache soixante secondes par les navigateurs.
 * Demander plus vite ne montrerait rien de plus.
 *
 * `enVol` empeche dix visiteurs simultanes de lancer dix releves.
 */
const directCache = { t: 0, par: new Map(), reprises: {}, tReprises: 0, enVol: false };
const DIRECT_AGE = 45000;
const REPRISE_AGE = 6 * 3600000;      // la date d'une saison ne bouge pas de l'heure

/* Le direct se POSE sur une liste de rencontres, ou qu'elle parte : la route
   publique et la socket servent la meme chose, et deux decorations separees
   auraient fini par ne plus montrer la meme page a deux joueurs. */
function avecDirect(l, t) {
  const vus = directCache.par;
  for (const m of l) {
    const s = vus.get(m.id);
    if (s && s.score) m.direct = { score: s.score, etat: s.etat, detail: s.detail };
  }
  directFrais(t || Date.now());
  return l;
}

/*
 * ---- CE QUI SE JOUE MAINTENANT, ET QU'ON NE PEUT PLUS PARIER ----
 *
 * Le tableau des paris ferme au coup d'envoi : `paris.ouverts` ne rend que ce
 * qui est encore acceptable, et c'est une regle qu'on ne touche pas — accepter
 * un pari sur un match commence, c'est accepter celui de quelqu'un qui regarde
 * le score.
 *
 * Mais une rencontre en cours a precisement disparu du tableau AU MOMENT ou
 * son score devient interessant. Un direct pose sur les rencontres ouvertes ne
 * pouvait donc jamais rien montrer : il decorait des matchs qui n'ont pas
 * commence.
 *
 * D'ou une SECONDE liste, a part. Elle ne porte aucune cote et n'ouvre aucun
 * bouton : c'est un tableau d'affichage, pas un marche. La regle de fermeture
 * reste exactement ou elle etait.
 */
function enDirect(t) {
  const vus = directCache.par;
  if (!vus.size) return [];
  const out = [];
  /* Une rencontre deplacee laisse une ancienne entree FERMEE a cote de la
     nouvelle (08/10/2026) : les deux s'apparient au meme match d'ESPN, et le
     tableau l'afficherait deux fois. On ne montre l'ancienne que si elle est
     seule. */
  const vivants = new Set();
  for (const m of paris.catalogue().matchs)
    if (!m.ferme && m.source && m.source.evenement) vivants.add(m.source.evenement);
  for (const m of paris.catalogue().matchs) {
    if (m.ferme && m.source && vivants.has(m.source.evenement)) continue;
    const s = vus.get(m.id);
    /* Commencee pour nous, ou pour ESPN : une NHL qu'ESPN voit en jeu 10 min
       avant l'heure du catalogue est fermee aux paris (second verrou) — sans
       ce second test, elle disparaissait des DEUX listes de la page. */
    const commencee = m.debut <= t || (s && (s.etat === 'in' || s.etat === 'post'));
    if (!commencee || t - m.debut > 4 * 3600000) continue;
    if (!s || !s.score) continue;
    out.push({ id: m.id, sport: m.sport, competition: m.competition,
               domicile: m.domicile, exterieur: m.exterieur, debut: m.debut,
               score: s.score, etat: s.etat, detail: s.detail, fini: !!s.fini });
  }
  out.sort((a, b) => a.debut - b.debut);
  return out;
}

/* ---- LE SECOND VERROU A SA PROPRE RELEVE (08/10/2026) ----
 *
 * La releve de l'affichage ne partait que lorsqu'une page la demandait, et ne
 * regardait qu'un quart d'heure devant l'heure du catalogue. Le verrou de
 * `paris.ouvert` en a besoin sans visiteur, et plus loin : une rencontre
 * AVANCEE d'un jour apres le dernier import (toutes les 12 h) restait pariable
 * apres le vrai match, faute d'avoir ete demandee a ESPN — qui l'apparie a
 * 36 h pres et l'aurait vue « post ». D'ou deux passes, sur les seules
 * rencontres encore ouvertes au catalogue (jamais celles d'il y a 4 h) :
 *   - PROCHE, chaque minute : ce qui commence dans la demi-heure ;
 *   - LARGE, chaque quart d'heure : tout ce qui commence dans les 36 h.
 * Et une passe des le demarrage : un redeploiement laissait le verrou vide
 * pendant la premiere minute. Les requetes sont faites PAR JOUR : la passe
 * large coute environ quatre journees par ligue, soit ~80 requetes par quart
 * d'heure sur le calendrier du 08/10. */
const VERROU_PROCHE_MS = Number(process.env.PARIS_VERROU_PROCHE_MS) || 60000;
const VERROU_LARGE_MS = Number(process.env.PARIS_VERROU_LARGE_MS) || 15 * 60000;
const verrouCache = { proche: 0, large: 0, enVol: false };
function verrouFrais(t) {
  if (verrouCache.enVol) return Promise.resolve(false);
  const large = t - verrouCache.large >= VERROU_LARGE_MS;
  if (!large && t - verrouCache.proche < VERROU_PROCHE_MS) return Promise.resolve(false);
  const horizon = large ? 36 * 3600000 : 30 * 60000;
  const lot = paris.catalogue().matchs.filter((m) => m.debut > t && m.debut <= t + horizon && !m.ferme);
  verrouCache.enVol = true;
  return (async () => {
    if (lot.length) {
      const par = await espn.releve(lot, { maintenant: t });
      paris.poseHeuresReelles(par, t);
      /* Le moneyline DraftKings de la meme releve, au carnet d'observation
         (lot 3). Dans son propre try : une observation qui leve ne doit
         jamais casser le verrou de fermeture. */
      try { prixObserve.noteDk(par, t); } catch (e) { console.log('[obs] verrou : ' + (e && e.message)); }
    }
    verrouCache.proche = t;
    if (large) verrouCache.large = t;
    return true;
  })().catch((e) => { console.log('[espn] verrou : ' + (e && e.message)); return false; })
      .finally(() => { verrouCache.enVol = false; });
}

/* L'etat de l'alimentation, plus celui du direct en jeu (lot 7) : mode,
   rencontres suivies, credits, rencontres completes, porte du dernier bilan.
   Dans son propre try : une observation qui leve ne casse jamais le panneau. */
function etatImportEtEnJeu() {
  const e = parisImport.etatImport();
  try { e.enJeu = parisEnJeu.etat(); } catch (err) { e.enJeu = { erreur: String((err && err.message) || err) }; }
  return e;
}

/* ---- LA PASSE RAPIDE DES RENCONTRES SUIVIES EN JEU (lot 7, 11/10/2026) ----
 *
 * L'observation du direct (paris_en_jeu.js) veut le score, les rouges et
 * l'horloge toutes les 15 s. Une lecture PROPRE a ce module aurait ajoute un
 * troisieme lecteur d'ESPN (apres l'affichage et le verrou), sur une API non
 * officielle dont on ne connait pas les limites : un 403 ou un 429 provoque
 * par lui aurait degrade le second verrou et le reglement gratuit (sceptique
 * du 09/10). C'est donc l'age de CE cache qui s'abaisse, pour les seules
 * rencontres suivies : la meme releve (`espn.releve`, 6 h de marge, donc un ou
 * deux jours par championnat), fusionnee dans `directCache.par` (l'affichage
 * les voit plus fraiches) et donnee au second verrou (`poseHeuresReelles`,
 * qui ne fait que fermer plus tot). Le module decide la cadence, compte ses
 * refus a part et recule tout seul sur 403/429 (`prendre`). Eteint, il ne
 * l'appelle jamais : rien ne change. */
async function directSuivies(lot, t, prendre) {
  const par = await espn.releve(lot, { maintenant: t, marge: 6 * 3600000, prendre });
  for (const [id, s] of par) directCache.par.set(id, s);
  paris.poseHeuresReelles(par, t);
  return par;
}

function directFrais(t) {
  if (directCache.enVol) return;
  const vieux = t - directCache.t > DIRECT_AGE;
  const vieillesReprises = t - directCache.tReprises > REPRISE_AGE;
  if (!vieux && !vieillesReprises) return;
  directCache.enVol = true;
  (async () => {
    if (vieux) {
      /* Ce qui se joue MAINTENANT, ou vient de finir : quatre heures en
         arriere couvrent la plus longue rencontre du catalogue, un quart
         d'heure en avant attrape celles qui commencent pendant qu'on regarde. */
      const encours = paris.catalogue().matchs.filter(
        (m) => m.debut <= t + 900000 && t - m.debut <= 4 * 3600000);
      directCache.par = encours.length ? await espn.releve(encours, { maintenant: t })
                                       : new Map();
      directCache.t = t;
      /* Ce que l'affichage a lu sert aussi le second verrou (paris.ouvert) :
         la table se fusionne, rien n'y est perdu. */
      paris.poseHeuresReelles(directCache.par, t);
    }
    if (vieillesReprises) {
      /* Pour chaque sport SANS rencontre ouverte, la date de son retour. On ne
         la demande que pour ceux-la : un sport qui joue n'a pas a s'excuser. */
      const ouverts = new Set(paris.ouverts(t).map((m) => m.sport));
      const parSport = new Map();
      for (const [ligue, chemin] of Object.entries(espn.CHEMINS)) {
        void chemin;
        const sport = (parisImport.LIGUES.find((x) => x.clef === ligue) || {}).sport;
        if (!sport || ouverts.has(sport)) continue;
        if (!parSport.has(sport)) parSport.set(sport, []);
        parSport.get(sport).push(ligue);
      }
      const out = {};
      for (const [sport, ligues] of parSport) {
        const quand = await espn.reprise(ligues, { maintenant: t });
        if (quand) out[sport] = quand;
      }
      directCache.reprises = out;
      directCache.tReprises = t;
    }
  })().catch((e) => console.log('[espn] releve : ' + (e && e.message)))
      .then(() => { directCache.enVol = false; });
}

const boutique = require('./boutique');
const skins = require('./skins');
let calendrierAuto = null;          // les minuteries de l alimentation
let enJeu = null;                   // les minuteries du direct en jeu (lot 7, observation)
let tennisArme = null;              // les minuteries du verrou du tennis (11/10/2026, eteint par defaut)
let communaute = null;              // new holder / believer / paper hand + releve (11/10/2026, TG_COMMUNAUTE, eteint par defaut)
let smartMoney = null;              // detecteur smart money Robinhood Chain, lecture seule (13/10/2026, SMART_MONEY, eteint par defaut)
let xQuotidien = null;
let tgCmd = null;
let horlogeAgents = null;           // les agents par jeton (AGENT_HORLOGE)
let financeInterval = null;         // l auto-financement du carburant depuis les frais (#6)
const journal = require('./journal');
const adminlog = require('./adminlog');
const reglages = require('./reglages');
const avatars = require('./avatars');

const table = new Table();
const game = new Game();
const chain = new Chain();
/* Le coffre des paris : meme colle, autre jeton, autre domaine de signature.
   Sans BET_VAULT_ADDRESS il existe quand meme — `suitLesRetraits()` rend
   faux, les depots ne sont pas suivis, et `hello` porte `betVault: null`. */
const chainBet = new Chain({ vault: cfg.BET_VAULT_ADDRESS, token: cfg.SWOGEBET_TOKEN,
                             domainName: 'SwogeBetVault' });

// ---- restore persisted balances (survives Railway redeploys via a volume) ----
/* Si l'etat existe mais n'est pas lisible, store.load() JETTE plutot que de
   rendre null : demarrer a vide ferait ecraser tous les soldes par la premiere
   sauvegarde automatique. On s'arrete franchement, avec le message. */
/* Les surcharges a chaud sont posees AVANT que quoi que ce soit lise `cfg`.
   Chargees apres, le premier tirage de la journee aurait applique la valeur
   d'origine pendant que le panneau affichait la surcharge. */
reglages.charge();

let saved;
try { saved = store.load(); }
catch (e) {
  console.error('\n' + (e && e.message) + '\n');
  process.exit(1);
}
if (saved) { game.hydrate(saved); console.log(`[store] restored ${game.players.size} players, jackpot=${game.jackpotStr()}, lastBlock=${game.lastBlock}`); }
else console.log('[store] no saved state (first run)');
/* La sauvegarde courante n'ecrit que ce qui a bouge ; elle glisse l'instantane
   complet toutes les cinq minutes. Voir fragments.js pour la mesure qui a
   motive le decoupage. */
function persist() { store.sauveVite(game); }
/* L'instantane COMPLET, tout de suite : avant un export, avant un import, et
   a l'arret. On ne telecharge pas un fichier vieux de cinq minutes. */
function persistComplet() { return store.save(game.serialize()); }
// Coalesced immediate save: fires ~1.2s after an important event so an abrupt
// kill (no SIGTERM) can't lose a deposit/stake/withdraw/jackpot/quest.
let _saveT = null;
function persistSoon() { if (_saveT) return; _saveT = setTimeout(() => { _saveT = null; persist(); }, 1200); }
console.log('[store] state file →', require('path').resolve(store.FILE), '(must be inside your Railway volume)');

// ---- Telegram notification helpers ----
let supplyWei = null; // SWOGE total supply (for the % staked), fetched once
const short = (a) => a ? a.slice(0, 6) + '…' + a.slice(-4) : '?';
/* Les annonces Telegram partent en parse_mode HTML, et le NOM DU JOUEUR est
   une chaine libre de 24 caracteres qu'il choisit lui-meme (setName). Sans
   echappement, un nom contenant un chevron casse le message — au mieux ; au
   pire il y injecte son propre balisage. Il existait deja un `esc` dans ce
   fichier, mais enferme dans une fonction : celui-ci est au niveau du module,
   la ou les annonces en ont besoin. */
const escHtml = (x) => String(x == null ? '' : x)
  .replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
/* fmtAmt abrege — 68.6k. C'est ce qu'il faut pour une annonce de gain, ou
   l'ordre de grandeur suffit. Un BULLETIN, lui, se lit au jeton pres : « peut
   rapporter 39.8k » quand le ticket dit 39 774 fait douter du chiffre, et un
   pari se prend sur un chiffre exact. Les paris sportifs utilisent celui-ci. */
const fmtExact = (n) => Math.round(Number(n) || 0).toLocaleString('en-US');
const fmtAmt = (s) => { const n = parseFloat(s || '0'); return n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : n.toFixed(n < 1 ? 4 : 0); };
function stakedPct() {
  if (!supplyWei || supplyWei.isZero()) return null;
  // percent × 1e4 → 4-decimal precision (0.01% basis points truncated tiny pools to 0.00%)
  const p4 = game.totalStaked().mul(1000000).div(supplyWei);
  const pct = p4.toNumber() / 10000;
  // show up to 4 decimals but drop trailing zeros (5% not 5.0000%, 0.0012% stays)
  return pct.toFixed(4).replace(/\.?0+$/, '');
}

/*
 * Gains de TOUS les jeux contre la banque.
 *
 * On annonce le BENEFICE, pas ce qui revient : «a gagne 1000» pour une mise de
 * 900 rendue 1000 ne veut rien dire. Le seuil porte donc lui aussi sur le
 * benefice — sinon une grosse mise a peine gagnante remplirait le canal.
 *
 * C'est exactement ce qui est arrive : le blackjack annoncait le retour brut,
 * mise comprise. Un joueur a la mise maximum de 10 000 declenchait « won
 * 20,000 » a chaque main gagnee — et pas un mot quand il perdait les memes
 * 10 000. Cent annonces plus tard, le canal donnait a voir un tricheur la ou
 * il n'y avait qu'un gros joueur a l'equilibre.
 * La mise et le retour sont rappeles sur la ligne du dessous : celui qui lit
 * n'a pas a deviner ce que couvre le chiffre.
 */
const NOM_TABLE = { holdem: "Casino Hold'em", three: 'Three Card', hilo: 'Hi-Lo', mines: 'Mines',
                    plinko: 'Plinko', bj: 'Blackjack', smash: 'Smash', spin: 'SWOGE Spin',
                    boulier: 'Boulier',
                    crash: 'Crash', p4: 'Connect 4', mp: 'Tic-Tac-Toe', dm: 'Checkers',
                    paris: 'SWOGE Bet', bonanza: 'SWOGE Bonanza', roulette: 'Roulette',
                    dod: 'DEAD SWOGE', chenil: 'SWOGE Kennel' };
/* L'image du jeu accompagne l'annonce. Ce sont les MEMES vignettes que sur la
   page des jeux, extraites une fois dans media/ : une annonce illustree se
   remarque dans un canal, et celle qui montre la table dont on parle se
   remarque a bon escient. Telegram va chercher l'image lui-meme, d'ou une
   adresse publique ; si elle ne repond pas, notifyPhoto retombe sur le texte
   seul et l'annonce part quand meme. */
/* Les sports pour lesquels une image existe reellement dans /media. Une
   liste EN DUR et non une construction de nom : `imageJeu` fabrique une URL
   sans verifier qu'elle repond, et Telegram refuse l'envoi entier quand la
   photo est introuvable. Un sport de plus ici, c'est un fichier de plus a
   deposer — dans cet ordre. */
const IMAGE_SPORT = { foot: 1, tennis: 1, nba: 1, nfl: 1, cricket: 1 };

/**
 * L'image d'un bulletin.
 *
 * Un pari sur UN SEUL sport merite l'image de ce sport : on voit de quoi il
 * s'agit avant d'avoir lu une ligne. Un combine qui melange foot et tennis
 * n'a pas d'image juste — la carte generique est alors la seule honnete.
 *
 * La regle porte sur le nombre de SPORTS, pas sur le nombre de jambes : un
 * combine de trois matchs de foot est tout aussi identifiable qu'un simple,
 * et meritait donc le meme traitement.
 */
function imageBulletin(jambes) {
  const sports = new Set();
  for (const j of (jambes || [])) {
    const m = paris.match(j.match);
    if (m && m.sport) sports.add(m.sport);
  }
  const seul = sports.size === 1 ? [...sports][0] : null;
  return (seul && IMAGE_SPORT[seul]) ? imageJeu('paris-' + seul) : imageJeu('paris');
}

/* ---- POURQUOI UN NUMERO DE TIRAGE DANS L'ADRESSE ----
 *
 * Telegram ne retelecharge pas une photo qu'il a deja vue : il retient
 * l'ADRESSE et renvoie le fichier qu'il en avait tire la premiere fois. Les
 * vignettes ont ete redessinees sans changer de nom de fichier — le site sert
 * bien les nouvelles, mais le canal continuait d'afficher les anciennes,
 * indefiniment.
 *
 * Le numero fait de chaque refonte une adresse neuve. A BUMPER a chaque fois
 * qu'on remplace le contenu de media/jeu-*.jpg ; ne rien changer d'autre. Le
 * serveur qui sert les images ignore la chaine de requete, elle ne coute donc
 * rien de plus qu'un cache vide chez Telegram.
 */
/* ---- TELEGRAM GARDE LES IMAGES PAR URL ----
 *
 * Une photo deja envoyee n'est pas retelechargee : Telegram ressert celle
 * qu'il a en cache pour cette adresse, et il la garde longtemps. Remplacer un
 * dessin sans changer son adresse ne change donc RIEN dans le canal — il
 * continue d'annoncer l'ancien, parfois pendant des jours, et il n'y a aucun
 * moyen de le lui faire oublier depuis le serveur.
 *
 * Ce numero est la seule facon de le dire. On le monte quand les dessins
 * changent ; l'adresse devient neuve, Telegram va rechercher le fichier.
 *
 * Il servait deja aux vignettes de jeux — et il ne servait qu'a elles. Les
 * dessins de la boutique et des personnages, eux, partaient a l'adresse nue :
 * les armures de la saison 3 ont ete redecoupees, et le canal a continue
 * d'afficher les anciennes. C'est ce qu'on nous a rapporte.
 *
 * 3 : les armes de la saison 2, les armures de la saison 3 et les quarante
 * trouvailles ont ete redessinees depuis le 2.
 *
 * 4 : SWOGE BONANZA. Son annonce partait SANS PHOTO — le canal montrait le
 * texte et rien d'autre. La vignette existe pourtant et repond : verifie a
 * l'instant, `media/jeu-bonanza.jpg?v=3` rend 200 et 66 467 octets de JPEG.
 *
 * Ce que ca veut dire : Telegram a demande cette adresse AVANT que le
 * fichier existe, a recu un 404, et il a garde le refus. Il ne redemande
 * pas. C'est exactement le piege que ce numero existe pour ouvrir — il
 * n'avait ete pense que pour un dessin REMPLACE, jamais pour un dessin
 * ARRIVE EN RETARD, alors que le symptome et le remede sont les memes.
 *
 * Le monter rend l'adresse neuve pour TOUTES les vignettes : Telegram va
 * toutes les rechercher une fois, ce qui ne coute rien. */
const TIRAGE_VIGNETTES = 4;

function imageJeu(jeu) {
  if (!cfg.GAME_IMAGE_BASE || !jeu) return null;
  return `${cfg.GAME_IMAGE_BASE.replace(/\/+$/, '')}/jeu-${jeu}.jpg?v=${TIRAGE_VIGNETTES}`;
}

/* Le dessin d'une piece, tel que le canal doit le voir. UN seul endroit
   construit cette adresse : elle etait ecrite en toutes lettres a trois
   endroits, et c'est exactement pour ca que le numero de tirage n'y etait
   pas — on l'aurait ajoute a l'un des trois. */
function imageBoutique(cle) {
  const base = siteBase();
  if (!base || !cle) return null;
  return `${base}/img/shop/tg/${encodeURIComponent(cle)}.jpg?v=${TIRAGE_VIGNETTES}`;
}

/* Et celui d'un personnage, meme raison. */
function imageSkin(id) {
  const base = siteBase();
  if (!base || !id) return null;
  return `${base}/img/skins/tg/skin_${encodeURIComponent(id)}.jpg?v=${TIRAGE_VIGNETTES}`;
}

/* ---- LE LIEN DE LA TABLE, DANS L'ANNONCE ----
 *
 * Une annonce disait qui avait gagne, combien, et montrait la table — mais
 * n'y menait pas. Le lecteur devait retenir le nom, quitter le canal,
 * retrouver le site, puis la bonne page : trois gestes entre l'envie de jouer
 * et la table, alors que l'annonce arrive justement au moment ou l'envie est
 * la.
 *
 * L'adresse se deduit de celle des images — meme site, un dossier au-dessus.
 * Rien de nouveau a configurer, et si `GAME_IMAGE_BASE` change de domaine, les
 * liens suivent.
 */
const PAGE_JEU = {
  holdem: 'swoge_casino.html?game=holdem', three: 'swoge_casino.html?game=three',
  hilo: 'swoge_casino.html?game=hilo', mines: 'swoge_casino.html?game=mines',
  plinko: 'plinko.html', bj: 'swoge_blackjack.html', smash: 'swoge_smash.html',
  spin: 'swoge_spin.html', boulier: 'boulier.html', crash: 'crash.html',
  roulette: 'roulette.html',
  p4: 'connect4.html', mp: 'morpion.html', dm: 'dames.html',
  bonanza: 'swoge_bonanza.html',
  dod: 'swoge_dod.html',
  chenil: 'swoge_chenil.html',
  pusher: 'swoge_pusher_live.html', paris: 'swogebet.html',
};
function siteBase() {
  if (!cfg.GAME_IMAGE_BASE) return null;
  return cfg.GAME_IMAGE_BASE.replace(/\/+$/, '').replace(/\/media$/, '');
}
/** La ligne « ouvrir la table », prete a coller au bas d'une annonce. Vide si
 *  le jeu n'a pas de page a lui : mieux vaut pas de lien qu'un lien mort. */
function lienJeu(jeu, libelle) {
  const base = siteBase(), page = PAGE_JEU[jeu];
  if (!base || !page) return '';
  return '\n<a href="' + base + '/' + page + '">' + (libelle || 'Play this table') + ' \u2197</a>';
}

/* ---- LE GAIN S'ANNONCE DANS SON JETON (11/10/2026) ----
 * Demande du proprietaire : « manque les notifs quand ca gagne au casino et
 * que c'est en $SWOGEBET qu'il a mise ». Treize appels etaient gardes par
 * `jeton !== 'swogebet'` (muets en $SWOGEBET), et le Crash, sans garde,
 * annoncait un gain $SWOGEBET en ecrivant « $SWOGE » — un faux chiffre public.
 * Le jeton est passe en 4e argument ; absent = $SWOGE, texte inchange octet
 * pour octet pour tous les appels $SWOGE.
 * LE MEME SEUIL `NOTIFY_WIN_MIN` : meme unite (jetons entiers, 18 decimales
 * pour les deux coffres, cfg.DECIMALS ; memes plafonds de mise CASINO_MAX_BET
 * et SMASH_MAX_BET quel que soit le jeton) et meme ordre de valeur — DexScreener
 * du 11/10/2026 : 1 $SWOGEBET = 0,00008047 $, 1 $SWOGE = 0,0000458 $, soit
 * 500 $SWOGEBET ~ 0,040 $ contre 500 $SWOGE ~ 0,023 $ (rapport 1,76). Un seuil
 * propre n'aurait rien coupe de different a ce rapport-la. */
function notifyTableWin(addr, jeu, { net, staked, payout, note }, jeton) {
  if (!(net >= cfg.NOTIFY_WIN_MIN)) return;
  const sym = Game.jetonMise(jeton) === 'swogebet' ? '$SWOGEBET' : '$SWOGE';
  tg.notifyPhoto(imageJeu(jeu),
            `🃏 <b>${NOM_TABLE[jeu] || jeu}</b>\n` +
            `${escHtml(game._p(addr).name)} won <b>+${fmtAmt(String(net))} ${sym}</b> 🐕\n` +
            `Stake ${fmtAmt(String(staked))} · returned ${fmtAmt(String(payout))}` +
            (note ? ` · ${note}` : '') + lienJeu(jeu));
}

/* ---------------------------------------------- un coffre vient de s'ouvrir
 *
 * Les autres annonces racontent un gain en jetons. Celle-ci raconte une
 * TROUVAILLE, et ce qui la rend interessante n'est pas ce que le joueur a
 * gagne : c'est ce qu'il lui RESTE A TROUVER.
 *
 * Deux chiffres, donc, et pas un de plus :
 *
 *   • le numero d'emission — « #7 of 10 ». Sur un mythique, cette ligne dit
 *     a tout le canal qu'il n'en reste que trois au monde. C'est la seule
 *     information qui fait ouvrir un coffre a quelqu'un d'autre ;
 *   • l'avancee du joueur dans SA famille — « Chaos 4/5 ». Un compteur qui
 *     approche de cinq se lit comme une histoire en cours.
 *
 * ---- ce qui est ANNONCE, et ce qui ne l'est pas ----
 *
 * Le seuil est une RARETE et pas un montant : c'est le seul critere qui ait
 * un sens ici, puisqu'un coffre ne rend jamais de jetons.
 *
 * ---- il avait ete regle trop haut ----
 *
 * A « epique et au-dessus », le canal ne recevait plus rien : 3 % des
 * ouvertures d'un coffre de bois, soit UNE ANNONCE TOUTES LES TRENTE-TROIS.
 * On ouvre dix coffres pour essayer, on ne voit rien, et on croit que la
 * fonction est cassee. C'est exactement ce qui s'est passe.
 *
 * Le raisonnement d'origine tenait pourtant — a « rare et au-dessus », cent
 * ouvertures d'un seul joueur font vingt-quatre messages et le mythique s'y
 * perd — mais il repondait a un probleme de GROS TRAFIC sur une boutique qui
 * vient d'ouvrir. Une annonce trop rare est un defaut certain aujourd'hui ;
 * une annonce trop frequente est un risque a partir d'un certain volume.
 *
 * ---- puis descendu jusqu'a zero, parce qu'il n'aurait jamais du exister ----
 *
 * Passe a « rare », le canal restait muet : trois coffres de bois ouverts
 * pour essayer ont sept chances sur dix de ne rendre que des communs. Le
 * seuil ne s'etait pas trompe de valeur, il s'etait trompe d'existence — la
 * demande etait « si quelqu'un achete, une notification apparait avec le
 * fruit qu'il a obtenu », sans condition. J'ai ajoute un filtre que personne
 * n'avait demande, pour resoudre un probleme que personne n'avait, et il a
 * fait passer une fonctionnalite qui marche pour une fonctionnalite cassee.
 *
 * CHAQUE ouverture est donc annoncee. Le reglage reste, inverse : il ne
 * protege plus par defaut, il sert le jour ou le canal sature vraiment —
 * COFFRE_ANNONCE_MIN=rare et on remonte d'un cran sans redeployer. Un
 * garde-fou qu'on active en voyant le probleme vaut mieux qu'un garde-fou
 * pose d'avance contre un probleme imagine.
 *
 * Frequences mesurees, par coffre :
 *   tout      bois 100 %  dore 100 %  mythique 100 %
 *   rare+     bois  24 %  dore  55 %  mythique  90 %
 *   epique+   bois   3 %  dore  17 %  mythique  56 %
 */
const COFFRE_RANGS = ['commun', 'rare', 'epique', 'legendaire', 'mythique'];
const COFFRE_ANNONCE = (() => {
  const mini = String(process.env.COFFRE_ANNONCE_MIN || 'commun').toLowerCase();
  const i = COFFRE_RANGS.indexOf(mini);
  return COFFRE_RANGS.slice(i < 0 ? 0 : i);
})();
/* ---- UNE ANNONCE NE COUPE JAMAIS UNE REPONSE DE JEU ----
 *
 * Mesure du 12/10/2026 : `notifyCoffre` lisait `base0`, une variable retiree
 * de ce fichier sans que la ligne qui la lisait le soit. Le chemin ne part que
 * sur une LIGNE COMPLETE — trois fois dans toute la vie de l'edition — et
 * aucun essai ne completait une ligne A TRAVERS LE SERVEUR (boutique.test.js
 * et xp.test.js le font sur le moteur seul, coffre_notif.test.js remplit la
 * course d'avance) : la ReferenceError n'avait jamais ete vue.
 * Elle remontait jusqu'au `catch` muet du message, et le gagnant du premier
 * prix (5 000 000 $SWOGE, deja credite par `_boutiqueLigne`) recevait
 * « server error » a la place de son coffre. Sur `perfectDay`, le `catch`
 * local renvoyait « base0 is not defined » et perdait la reponse entiere.
 *
 * L'annonce est un effet de bord : le geste est DEJA fait quand elle part.
 * Elle passe donc par ici, et son echec s'ecrit dans le journal du serveur,
 * jamais dans la reponse du joueur. annonces_monde.test.js complete une ligne
 * par les quatre chemins qui le peuvent (shopOpen, marketBuy, freeChestOpen,
 * perfectDay) avec un faux Telegram. */
function annonceSure(quoi, f) {
  try { f(); }
  catch (e) { console.error('[annonce]', quoi, (e && e.stack) || e); }
}

/* ---- LA LIGNE COMPLETE ----
 *
 * Une annonce a elle, et plus une branche de `notifyCoffre` : une ligne se
 * ferme aussi par le MARCHE, ou il n'y a ni coffre, ni numero d'emission. Le
 * marche appelait `notifyCoffre` avec un faux coffre, et la seconde moitie de
 * la fonction partait quand meme : « pulled X from a undefined · #undefined of
 * undefined ».
 *
 * Les montants sont LUS dans `boutique.PRIX_LIGNE`. La phrase disait « 50M,
 * then 30M, then 10M » en dur, restee de l'avant-division par dix : les prix
 * reels sont 5 000 000, 3 000 000 et 1 000 000 (boutique.js), et l'annonce
 * promettait dix fois ce que la course paie. Elle donne aussi les prix QUI
 * RESTENT, pas la liste depuis le premier : apres la premiere ligne, « first
 * line wins » ne veut plus rien dire. */
function annonceLigne(ligne, item) {
  if (!ligne) return;
  const base = siteBase();
  const course = game.boutiqueCourse();
  const restants = boutique.PRIX_LIGNE.slice(boutique.PRIX_LIGNE.length - course.restant);
  const rang = ['FIRST', 'SECOND', 'THIRD'][ligne.rang - 1] || ('#' + ligne.rang);
  tg.notifyPhoto(imageBoutique(item && item.cle),
    `\uD83C\uDFC6 <b>${rang} COMPLETE LINE</b>\n` +
    `${escHtml(ligne.nom)} finished the <b>${escHtml(ligne.familleNom)}</b> collection \u2014 all five tiers\n\n` +
    `Prize: <b>${fmtAmt(String(ligne.prix))} $SWOGE</b>\n` +
    (restants.length
      ? `${restants.length} prize${restants.length > 1 ? 's' : ''} left \u2014 the next line wins `
        + restants.map((x) => fmtAmt(String(x))).join(', then ') + ' $SWOGE'
      : `<b>All ${boutique.PRIX_LIGNE.length} prizes are gone.</b> The race is over.`) +
    (base ? `\n<a href="${base}/games.html">Open a chest \u2197</a>` : ''));
}

function notifyCoffre(addr, g) {
  annonceSure('coffre', () => notifyCoffreBrut(addr, g));
}
function notifyCoffreBrut(addr, g) {
  /* UNE LIGNE COMPLETEE PART TOUJOURS, quelle que soit la rarete du dernier
     fruit. C'est l'annonce la plus forte du canal — il n'y en aura que trois
     dans toute la vie de l'edition — et la retenir parce que la cinquieme
     case etait un commun serait absurde. Elle part dans son propre filet :
     une faute dans l'une ne doit pas taire l'autre. */
  if (g && g.ligne) annonceSure('ligne', () => annonceLigne(g.ligne, g.item));
  /* Ce qui suit decrit un TIRAGE : sans coffre ni numero d'emission, il n'y
     a rien a dire, et le dire quand meme ecrivait « undefined ». */
  if (!g || !g.item || !g.coffreNom || !(g.plafond > 0)) return;
  if (COFFRE_ANNONCE.indexOf(g.rarete) < 0) return;
  const cat = boutique;
  const fam = cat.famille(g.item.famille);
  const rar = cat.rarete(g.rarete);
  const inv = game._p(addr).objets || {};
  /* Combien de fruits de cette famille le joueur possede, sur cinq. */
  const eus = cat.ITEMS.filter((o) => o.famille === g.item.famille && inv[o.id]).length;

  const reste = g.plafond - g.emis;
  /* L'adresse du dessin se DEDUIT du site, elle ne s'ecrit pas ici : posee en
     dur, elle aurait continue de pointer sur la production le jour ou l'on
     essaie autre chose, et l'annonce aurait montre un fruit qui n'est pas
     celui du serveur qui parle. */
  const base = siteBase();
  /* ---- L'IMAGE PART EN JPEG, PAS EN WEBP ----
   *
   * `sendPhoto` de Telegram accepte JPEG, PNG et GIF. Le WebP n'est accepte
   * que pour les AUTOCOLLANTS : une photo en .webp est refusee, et le module
   * retombe sur un message texte sans image.
   *
   * Le defaut etait invisible de l'interieur — un test de bout en bout a
   * montre trente-neuf appels partis sur quarante ouvertures, tous corrects,
   * tous en .webp. Le code marchait ; c'est Telegram qui refusait au bout du
   * fil.
   *
   * Les trente-six dessins ont donc un double en JPEG, composes sur le fond
   * sombre du site — le JPEG n'a pas de transparence, et sans fond choisi le
   * vide devient noir pur et les fruits sombres disparaissent dedans. */
  /* Le mot et l'embl\u00E8me suivent la SAISON. \u00AB MYTHIC FRUIT \u00BB sous le dessin
     d'une hache aurait fait douter de tout le reste du message. Une table
     plutot qu'un test binaire : la quatrieme saison n'a pas ajoute de
     branche, juste une ligne. */
  const sai = boutique.saison(g.saison) || boutique.SAISONS[0];
  const mot = String(sai.sujet || 'item').toUpperCase();
  const EMBLEME_SUJET = { fruit: '\uD83C\uDF4E', weapon: '\u2694\uFE0F', armor: '\uD83D\uDEE1\uFE0F', ring: '\uD83D\uDC8D' };
  const embleme = EMBLEME_SUJET[sai.sujet] || '\u2728';
  tg.notifyPhoto(imageBoutique(g.item.cle),
    `${embleme} <b>${escHtml(rar.nom.toUpperCase())} ${mot}</b>\n` +
    `${escHtml(game._p(addr).name)} pulled <b>${escHtml(g.item.nom)}</b> ` +
    `from a ${escHtml(g.coffreNom)}\n\n` +
    `<b>#${g.emis} of ${g.plafond}</b>` +
    (reste > 0 ? ` \u00b7 only ${reste} left` : ' \u00b7 <b>the last one</b>') + `\n` +
    `${escHtml(fam.nom)} collection: <b>${eus}/5</b>` +
    (eus === 5 ? ' \u2705 complete' : '') +
    (base ? `\n<a href="${base}/games.html">Open a chest \u2197</a>` : ''));
}

/* ---- UNE PORTE DE DONJON VIENT DE S'OUVRIR ----
 *
 * La meme raison que la diffusion en jeu : la plupart des gens ne sont pas
 * connectes au moment ou un gardien tombe. Le canal raconte ce qui se passe
 * dans le monde ; il ne peut plus servir de rendez-vous.
 *
 * ---- CE QU'ELLE PROMETTAIT, ET QUI ETAIT FAUX (12/10/2026) ----
 *
 * Le texte avait ete ecrit pour la Forge, a l'epoque des trois minutes :
 * « Optimus », « The Foundry Brute », « Get in ». Trois donjons sont venus
 * depuis, et les quatre portes s'annoncaient avec la meme phrase — une porte
 * de la Cave, ouverte par la Deep Carapace, promettait la relique de la
 * Fonderie alors que Dreadstump garantit de l'epique. Et la porte dure
 * desormais `PORTAIL.duree` = 40 s : `Math.round(40 / 60)` ecrivait
 * « 1 minutes », et « Get in » promettait a un lecteur du canal une porte
 * qui sera fermee avant que sa page ait fini de charger.
 *
 * Tout vient donc des tables du monde — le nom du donjon (`DONJONS`), qui
 * l'ouvre et qui l'attend (`MONSTRES`), ce qui tombe a coup sur
 * (`BUTIN_GARANTI`) — et la duree s'ecrit dans son unite. Le lien ouvre le
 * Nexus (le hall d ou part le monde), sans promettre la porte.
 *
 * On ne dit PAS ou elle est. Ce n'est pas un oubli : une coordonnee dans le
 * canal ferait de l'annonce une carte au tresor lisible par n'importe qui.
 *
 * L'image est la porte du donjon, composee sur le fond sombre du site :
 * Telegram refuse le WebP en photo, et une annonce sans image se lit comme
 * une ligne de journal systeme.
 */
function dureeEnClair(s) {
  const n = Math.max(0, Math.round(Number(s) || 0));
  if (n >= 120) return `${Math.round(n / 60)} minutes`;
  return `${n} second${n === 1 ? '' : 's'}`;
}
function legendePortail(p, nom) {
  const cle = String(p && p.donjon || '');
  const D = monde.DONJONS[cle];
  if (!D) return null;
  const nomDe = (esp) => (monde.MONSTRES[esp] && monde.MONSTRES[esp].nom) || null;
  const ouvreur = nomDe(D.ouvreur), boss = nomDe(D.boss);
  const R = boutique.rarete(monde.BUTIN_GARANTI[D.boss]);
  const lieu = /^the\s/i.test(D.nom) ? D.nom : 'the ' + D.nom;
  const article = (mot) => (/^[aeiou]/i.test(mot) ? 'an' : 'a');
  const base = siteBase();
  return `\uD83C\uDF00 <b>A PORTAL TO ${escHtml(lieu.toUpperCase())} IS OPEN</b>\n` +
    (ouvreur
      ? (nom ? `${escHtml(nom)} brought down <b>${escHtml(ouvreur)}</b> and tore one open\n\n`
             : `<b>${escHtml(ouvreur)}</b> fell, and one tore open\n\n`)
      : '\n') +
    `It closes in <b>${dureeEnClair(monde.PORTAIL.duree)}</b> \u2014 only players already in the world can reach it\n` +
    /* ---- OU IL ATTEND, ET CE QU'IL DONNE ----
     * Relecture du 12/10/2026 : la phrase disait « waits at the bottom » pour
     * les quatre, et le Warden de l'Arene attend au CENTRE (`bossAu`). Et
     * « always drops » promettait plus que le jeu : la piece du boss sort d'un
     * lot fini (`tireButin`, `tireButinDonjon` : null quand il est vide — 16
     * reliques pour l'Arene, renouvelees par le seul rachat), et un lot vide ne
     * fait tomber aucun sac. On dit donc la rarete, et sa limite. */
    (boss ? `${escHtml(boss)} waits ${D.bossAu === 'centre' ? 'at the centre' : 'at the bottom'}`
          : `A keeper waits ${D.bossAu === 'centre' ? 'at the centre' : 'at the bottom'}`) +
    (R ? ` and drops ${article(R.nom)} <b>${escHtml(R.nom)}</b> piece while copies last`
       : '') +
    (base ? `\n<a href="${base}/nexus.html">Open the Nexus \u2197</a>` : '');
}
function annoncePortail(p, nom) {
  annonceSure('portail', () => {
    const legende = legendePortail(p, nom);
    if (!legende) return;
    /* Par `imageBoutique` comme le reste : la porte est un dessin du site, et
       elle a le meme cache a contourner que les autres. */
    tg.notifyPhoto(imageBoutique('portail_' + p.donjon), legende);
  });
}

/* ---- UN SKIN VIENT D'ETRE ACHETE ----
 *
 * Rien a voir avec les saisons \u2014 donc rien a voir avec `notifyCoffre` \u2014
 * mais c'est le meme achat aux yeux du canal : de l'argent depense contre un
 * objet, avec une image. Le dessin part depuis `img/skins/tg/`, converti a
 * part des objets de boutique parce que les deux dossiers n'ont jamais
 * besoin d'etre synchronises entre eux. */
/* Dans le meme filet que les coffres : l'achat est fait et paye quand
   l'annonce part, et une faute de redaction ne doit pas couper la reponse
   `skinBuy` (elle suit l'appel, server.js `m.type === 'skinBuy'`). */
function notifySkinBuy(addr, r) {
  annonceSure('skin', () => notifySkinBuyBrut(addr, r));
}
function notifySkinBuyBrut(addr, r) {
  const s = skins.skin(r.id);
  if (!s) return;
  const base = siteBase();
  tg.notifyPhoto(imageSkin(s.id),
    `\ud83c\udfad <b>NEW SKIN</b>\n` +
    `${escHtml(game._p(addr).name)} bought <b>${escHtml(s.nom)}</b> ` +
    /* L'unite vient de l'ACHAT, pas du canal. Un skin paye en or annonce en
       $SWOGE raconte un depot qui n'a pas eu lieu, sur le seul canal ou tout
       le monde lit les montants. */
    (r.monnaie === 'or'
      ? `for <b>${Number(r.prix).toLocaleString('en-US')} gold</b>\n\n`
      : `for <b>${fmtAmt(String(r.prix))} $SWOGE</b>\n\n`) +
    `${'\u2b50'.repeat(s.puissance)}${'\u2606'.repeat(6 - s.puissance)}` +
    (base ? `\n<a href="${base}/games.html">Open the shop \u2197</a>` : ''));
}

/* ------------------------------------------------ un pari vient d'etre pose
 *
 * Les autres annonces racontent un GAIN — elles arrivent apres coup, quand
 * tout est joue. Celle-ci raconte un ENGAGEMENT : un pari sportif reste ouvert
 * jusqu'au coup de sifflet, parfois des heures. C'est la seule annonce du
 * canal qu'on peut encore suivre en direct, et la seule qui donne envie de
 * prendre le meme.
 *
 * ELLE PART A LA POSE, PAS AU REGLEMENT. Annoncer un combine a 32 fois la mise
 * une fois qu'il est perdu n'interesse personne ; l'annoncer pendant que les
 * matchs se jouent, si.
 *
 * LA LEGENDE D'UNE PHOTO TELEGRAM EST BORNEE A 1024 CARACTERES. Huit jambes de
 * noms d'equipes longs peuvent en approcher : au-dela, l'API refuse TOUT le
 * message. On coupe donc la liste et on annonce ce qu'on a coupe, plutot que
 * de risquer une annonce qui ne part pas.
 */
const NOM_ISSUE   = { '1': 'Home', 'N': 'Draw', '2': 'Away' };
const NOM_ISSUE_2 = { '1': 'Player 1', '2': 'Player 2' };
/* Le libelle depend du SPORT, pas du nombre d'issues : la NFL, la NBA et le
   cricket n'en ont que deux eux aussi, mais opposent des EQUIPES. Seul le
   tennis oppose deux personnes. */
const nomIssue = (m, choix) => {
  const duel = m && m.sport === 'tennis' && (m.issues || []).length === 2;
  return (duel ? NOM_ISSUE_2 : NOM_ISSUE)[choix] || choix;
};   // tennis, NBA : pas de domicile
const ICONE_SPORT = { foot: '⚽', tennis: '🎾', nba: '🏀' };

/* L'HEURE DU COUP D'ENVOI FAIT LA DIFFERENCE ENTRE UNE ANNONCE ET UN BULLETIN.
   Quelqu'un qui lit le canal peut encore prendre le meme pari — mais seulement
   si le match n'a pas commence. Sans l'heure, il doit ouvrir la page pour le
   savoir. On l'ecrit en UTC : le canal est international, une heure locale
   serait celle du serveur et de personne d'autre. */
function heureMatch(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return '';
  const j = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getUTCDay()];
  const mo = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()];
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const auj = new Date();
  const memeJour = d.getUTCFullYear() === auj.getUTCFullYear() && d.getUTCMonth() === auj.getUTCMonth()
                && d.getUTCDate() === auj.getUTCDate();
  return memeJour ? `today ${hh}:${mm} UTC` : `${j} ${d.getUTCDate()} ${mo}, ${hh}:${mm} UTC`;
}

function notifyBetPlaced(addr, pari) {
  if (!pari || !(pari.mise >= cfg.NOTIFY_BET_MIN)) return;
  const jambes = pari.jambes || [];
  const n = jambes.length;

  /* Deux lignes par selection : l'affiche, puis le pari. Sur huit jambes, une
     seule ligne par selection depasse la largeur d'un telephone et se replie
     n'importe ou — la deuxieme ligne est ce qui rend la liste lisible. */
  const ligne = (j) => {
    const m = paris.match(j.match);
    if (!m) return null;
    const nom = nomIssue(m, j.choix);
    const ic = ICONE_SPORT[m.sport] || '•';
    const quand = heureMatch(m.debut);
    return `${ic} <b>${escHtml(m.domicile)} – ${escHtml(m.exterieur)}</b>` +
           (m.competition ? `  <i>${escHtml(m.competition)}</i>` : '') + '\n' +
           `      ${escHtml(nom)} @ ${Number(j.cote).toFixed(2)}` + (quand ? ` · ${quand}` : '');
  };

  let lignes = jambes.map(ligne).filter(Boolean);
  /* La legende d'une photo Telegram est bornee a 1024 caracteres, et l'API
     refuse TOUT le message au-dela. On coupe la liste et on annonce ce qu'on a
     coupe, plutot que de laisser croire au combine entier. */
  const LIMITE = 720;
  let coupees = 0;
  while (lignes.join('\n').length > LIMITE && lignes.length > 1) { lignes.pop(); coupees++; }
  if (coupees) lignes.push(`      … and ${coupees} more selection${coupees > 1 ? 's' : ''}`);

  const titre = n > 1 ? `${n}-fold accumulator` : 'Single bet';
  const benefice = Math.max(0, Math.round(pari.rapport - pari.mise));
  /* La monnaie du TICKET. Les paris se jouent en $SWOGEBET ; ecrire
     « 100,000 $SWOGE » pour une mise de 100 000 $SWOGEBET, c'est annoncer
     mille fois trop d'argent. */
  const sym = symboleTicket(pari);
  tg.notifyPhoto(imageBulletin(jambes),
    `🎟️ <b>SWOGE BET</b> · ${titre}\n` +
    `<b>${escHtml(game._p(addr).name)}</b> just placed a bet\n\n` +
    lignes.join('\n') + '\n\n' +
    `Total odds <b>${Number(pari.cote).toFixed(2)}</b>\n` +
    `Stake <b>${fmtExact(pari.mise)} ${sym}</b>\n` +
    `Returns <b>${fmtExact(pari.rapport)} ${sym}</b> <i>(+${fmtExact(benefice)})</i>`);
}

/** Ce que porte un ticket : $SWOGEBET depuis le coffre des paris, $SWOGE pour
    un ticket d'avant. Le canal ecrit la monnaie du ticket, pas une constante. */
function symboleTicket(pari) {
  return Game.jetonDuTicket(pari) === 'swogebet' ? '$SWOGEBET' : '$SWOGE';
}

/** « 12,000 $SWOGEBET », ou « 12,000 $SWOGEBET and 500 $SWOGE » quand un
    reglement mele des tickets des deux epoques ; sans les deux, l'un des deux
    totaux serait faux. */
function payeParMonnaie(r) {
  const bet = Number(r.payeBet) || 0, swoge = Number(r.payeSwoge) || 0;
  if (bet > 0 && swoge > 0) return `${fmtExact(bet)} $SWOGEBET and ${fmtExact(swoge)} $SWOGE`;
  if (swoge > 0 && !(bet > 0)) return `${fmtExact(swoge)} $SWOGE`;
  return `${fmtExact(bet > 0 ? bet : r.paye)} $SWOGEBET`;
}

/** Le meme mot pour un remboursement : ce qui est rendu, par monnaie. */
function renduParMonnaie(r) {
  const bet = Number(r.renduBet) || 0, swoge = Number(r.renduSwoge) || 0;
  if (bet > 0 && swoge > 0) return `${fmtExact(bet)} $SWOGEBET and ${fmtExact(swoge)} $SWOGE`;
  if (swoge > 0 && !(bet > 0)) return `${fmtExact(swoge)} $SWOGE`;
  return `${fmtExact(bet > 0 ? bet : (r.rendu || 0))} $SWOGEBET`;
}

/* ------------------------------------------------- un match vient de tomber
 *
 * Le canal annoncait la POSE et jamais l'issue : on voyait partir des combines
 * a trente fois la mise sans jamais savoir ce qu'ils etaient devenus. Une
 * moitie d'histoire ne tient pas un canal.
 *
 * UNE ANNONCE PAR MATCH REGLE, PAS UNE PAR PARI. Un match populaire regle des
 * centaines de bulletins ; les annoncer un par un noierait le canal le temps
 * d'un coup de sifflet. On donne le total et le plus gros gagnant — c'est ce
 * qu'un tableau d'affichage montre.
 *
 * ET SEULEMENT S'IL Y A UN GAGNANT. Le canal ne publie que des gains ; un
 * « personne n'a gagne » repete a chaque match serait du bruit, et ce n'est
 * pas le genre de nouvelle qu'on va chercher.
 */
function notifyBetsSettled(r) {
  if (!r || !(r.gagnants > 0)) return;
  const m = paris.match(r.match);
  const issue = nomIssue(m, r.resultat);
  const affiche = m ? `${escHtml(m.domicile)} – ${escHtml(m.exterieur)}` : escHtml(r.match);
  const ic = (m && ICONE_SPORT[m.sport]) || '✅';

  let txt = `${ic} <b>SWOGE BET</b> · full time\n` +
            `<b>${affiche}</b> — ${escHtml(issue)}\n\n` +
            `${r.gagnants} winning bet${r.gagnants > 1 ? 's' : ''} · ` +
            `<b>${payeParMonnaie(r)}</b> paid out`;
  if (r.top) {
    const t = r.top;
    txt += `\nBiggest: <b>${escHtml(game._p(t.addr).name)}</b> +${fmtExact(t.rendu - t.mise)} ${symboleTicket(t)}` +
           ` · ${t.jambes > 1 ? t.jambes + '-fold' : 'single'} @ ${Number(t.cote).toFixed(2)}`;
  }
  /* Le reglement porte sur UN match : son sport est connu sans ambiguite. */
  tg.notifyPhoto(imageBulletin([{ match: r.match }]), txt);
}

/* Le robinet de developpement ne s'ouvre QUE sur un serveur sans chaine. Un
   serveur de production a forcement un coffre ou un signataire ; s'il en a un,
   la variable d'environnement ne suffit plus. */
const FAUCET_OK = process.env.DEV_FAUCET === '1' && !cfg.VAULT_ADDRESS && !cfg.SIGNER_PRIVATE_KEY;
if (process.env.DEV_FAUCET === '1' && !FAUCET_OK)
  console.warn('[secu] DEV_FAUCET=1 IGNORE : un coffre ou un signataire est configure, l argent est reel.');
if (FAUCET_OK)
  console.warn('[secu] DEV_FAUCET=1 ACTIF : n importe qui peut se crediter 1000 $SWOGE. A ne jamais laisser en production.');
if (!cfg.TG_BACKUP_CHAT_ID && !cfg.TG_CHAT_ID)
  console.warn('[secu] aucun canal Telegram : AUCUNE sauvegarde ne quitte cette machine.\n' +
               '       state.json et son .bak sont sur le meme volume — si ce volume disparait,\n' +
               '       tous les soldes disparaissent avec lui.');
if (!cfg.ADMIN_KEY)
  console.warn('[secu] ADMIN_KEY absente : /admin, /players, /stats, /audit, /repare et /burn sont FERMES.\n' +
               '       Posez ADMIN_KEY dans les variables d environnement pour les ouvrir.');
/* Le dire au demarrage plutot que de le laisser decouvrir par un bouton qui
   renvoie ailleurs : sans cle, le panneau retombe sur un lien vers Relay, ce
   qui marche, mais fait sortir le joueur du site. */
console.log(relay.actif()
  ? '[relay] cle presente : adresses de depot actives (SOL, BTC, USDT-TRON, ETH, Base)'
  : '[relay] pas de RELAY_API_KEY : le panneau enverra les joueurs sur relay.link au lieu\n' +
    '        d afficher une adresse de depot. Posez la variable pour garder le tunnel sur le site.');

/**
 * Ce qu'un client recoit une fois identifie. Une seule definition pour la
 * connexion par signature ET pour la reprise de session : deux charges
 * distinctes finiraient par diverger, et la page reprise aurait un ecran
 * different de la page connectee.
 */
function charge(ws, rec, extra) {
  return Object.assign({
    type: 'auth', address: rec, balance: game.balanceStr(rec),
    betBalance: game.betBalanceStr(rec),
    fairness: game.fairness(rec), quests: game.questState(rec),
    /* CE QUI ATTEND LE JOUEUR part avec l'authentification, pas sur demande :
       la pastille doit etre allumee AVANT qu'il pense a regarder, sinon elle
       ne sert a rien — c'est elle qui le ramene, pas le bouton. */
    attente: game.enAttente(rec), offert: game.coffreOffert(rec),
    parfait: game.parfaitEtat(rec),
    stake: game.stakeInfo(rec), bj: game.bjState(rec), niveau: game.niveau(rec),
    casino: game.casinoState(rec), hilo: game.hiloState(rec), mines: game.minesState(rec),
    casinoPay: require('./casino').PAY,
    casinoMin: cfg.CASINO_MIN_BET, casinoMax: cfg.CASINO_MAX_BET,
    /* Les bornes du blackjack partent AVEC l'etat, comme celles du casino. La
       page les cadenassait en dur a quatre endroits : changer la limite
       demandait deux depots au lieu d'une variable. */
    bjMin: cfg.BJ_MIN_BET, bjMax: cfg.BJ_MAX_BET,
    /* Le plafond annexe et les tables de gain suivent le meme chemin : la page
       affiche « 25:1 » parce que le serveur paie 25:1, pas parce qu'un
       graphiste l'a ecrit dans une image. */
    bjSideMax: cfg.BJ_SIDE_MAX_BET,
    bjPay: { pp: cfg.BJ_PP_PAY, tp: cfg.BJ_213_PAY, ins: cfg.BJ_INS_PAY },
    hiloEdgeBps: cfg.HILO_EDGE_BPS,
    minesEdgeBps: cfg.MINES_EDGE_BPS, minesDefaut: cfg.MINES_DEFAUT,
    minesChoix: cfg.MINES_CHOIX, minesBareme: game.minesBareme(),
    bonanzaBareme: game.bonanzaBareme(),
    dodBareme: game.dodBareme(),
    chenilBareme: game.chenilBareme(),
    plinkoBaremes: game.plinkoBaremes(), plinkoRangees: cfg.PLINKO_RANGEES,
    plinkoRisque: cfg.PLINKO_RISQUE, plinkoEdgeBps: cfg.PLINKO_EDGE_BPS,
    /* Le bareme du boulier et la cagnotte partent avec l'etat : la page ne
       calcule aucune probabilite et n'ecrit aucun lot en dur, sinon les deux
       finissent par diverger et c'est l'affichage qui a tort juste avant de
       miser. */
    boulierBareme: game.boulierBareme(), boulier: game.boulierEtat(Date.now(), rec),
    // La manche du Crash est en cours quoi qu'il arrive : un joueur qui se
    // connecte a la 4e seconde doit voir la courbe la ou elle en est, pas un
    // ecran vide jusqu'a la manche suivante.
    crash: game.crashEtat(Date.now(), rec),
    volcano: { meter: game.volcanoMeterOf(rec) }, bonus: game.bonusState(rec),
    // le jeton qui evite de resigner a la page suivante
    session: session.emettre(game.sessionSecret, rec, cfg.SESSION_TTL_SEC),
    sessionTtl: cfg.SESSION_TTL_SEC,
  }, extra || {});
}

/** Rattache une socket a un joueur. Meme chemin pour les deux facons d'entrer. */
function attacher(ws, rec) {
  ws.addr = rec;
  if (!byAddr.has(rec)) byAddr.set(rec, new Set());
  byAddr.get(rec).add(ws);
}

const clients = new Set();                 // all sockets
const byAddr = new Map();                  // addr -> Set(sockets)
/* Qui est present dans le Nexus, la ou les joueurs se croisent. Une simple
   liste de sockets — la position de chacun vit directement sur sa propre
   socket (`ws.nexusEtat`), pas dans un objet a part a tenir synchronise. */
const nexusClients = new Set();
const NEXUS_DIRS = new Set(['up', 'down', 'left', 'right']);
const NEXUS_ANIMS = new Set(['idle', 'run', 'jump']);

/* ---------------------------------------------------- LE MONDE DE COMBAT
 *
 * UN seul monde, partage par tous. Ce n'est pas une limite technique : c'est
 * le sens du jeu. Un monde par joueur, et on ne croise jamais personne ; le
 * Nexus n'aurait plus rien a annoncer, et la mort n'aurait aucun temoin.
 *
 * Il est cree au demarrage et vit tant que le processus vit. Les monstres
 * bougent meme quand personne ne regarde — c'est ce qui fait qu'on entre
 * dans un endroit qui existait avant nous, et non dans un decor qui
 * s'allume a l'ouverture de la porte.
 *
 * `realmClients` tient les sockets presentes dans le monde ; l'etat du
 * joueur, lui, vit dans le Realm sous son adresse. Une socket qui tombe est
 * retiree des deux.
 */
const { Realm } = require('./realm');
const monde = require('./monde');
const sacs = require('./sacs');
/* L'ordre des stats part au client avec la carte : c'est celui des colonnes
   de la planche de potions. */
const personnages = require('./personnages');
/* ---- LE TIRAGE DES PIECES QUI TOMBENT ----
 * `monde.js` decide de la RARETE, `realm.js` fait tomber le sac, et ni l'un ni
 * l'autre ne connait la boutique. C'est `game.tireButin` qui transforme une
 * rarete en piece : le registre des exemplaires emis vit la-bas, et un plafond
 * applique loin du registre qui le tient serait un plafond qu'on oublierait.
 *
 * Ce fichier ne fait donc plus que brancher les deux. */
/* `garanti` : le butin d'une SALLE GARDEE, qui descend d'un cran plutot que
   de ne rien donner quand la saison n'a plus de reliques. Le butin ordinaire
   d'un monstre, lui, a le droit d'etre vide — c'est meme le cas normal. */
const realm = new Realm({
  tireObjet: (r, a, garanti) => (garanti ? game.tireButinGaranti(r, a) : game.tireButin(r, a)),
});

/* ==================== DEUX MONDES OUVERTS ====================
 *
 * Le Nexus a deux portes au nord. Elles menent a deux simulations distinctes,
 * pas a deux endroits d'une meme carte : c'est le meme choix qu'ont fait les
 * donjons, et pour la meme raison. Deux mondes aux MEMES coordonnees separes
 * par un drapeau auraient demande de verifier ce drapeau dans les six boucles
 * de combat, et un oubli aurait fait toucher quelqu'un d'un autre monde, en
 * silence. Ici l'isolation est une STRUCTURE.
 *
 * ---- le plancher de rarete ----
 *
 * Le monde rouge tire dans le meme catalogue, mais rien n'en sort en dessous
 * du legendaire. On ne lui donne donc pas une table a part — une deuxieme
 * liste d'objets aurait fini par diverger de la premiere, et il aurait fallu
 * penser a l'alimenter a chaque saison. On MONTE la rarete demandee par
 * l'anneau, ce qui garde la geographie : la terre y rend du legendaire, la
 * lave y rend toujours du mythique. Le danger de la carte s'ajoute a celui de
 * l'anneau, il ne l'ecrase pas.
 *
 * Le butin GARANTI d'une salle gardee descend d'un cran quand la saison n'a
 * plus de pieces — mais jamais sous le plancher. Sans cette borne, une salle
 * gardee du monde rouge finirait par rendre du commun le jour ou le stock
 * legendaire s'epuise, ce qui est exactement la promesse qu'on ne veut pas
 * casser. Mieux vaut ne rien rendre que rendre moins que promis.
 */
const RANGS = boutique.RARETES.map((r) => r.cle);
const PLANCHER_CRIMSON = 'legendaire';

/** La plus haute des deux raretes. `RANGS` monte du commun a la relique. */
function monteAu(rarete, plancher) {
  const i = RANGS.indexOf(rarete), p = RANGS.indexOf(plancher);
  if (i < 0) return rarete;                       // rarete inconnue : on n'invente pas
  return i >= p ? rarete : plancher;
}

/** Tire au moins `plancher`, en descendant jusqu'a lui et pas plus bas. */
function tireAuMoins(rarete, alea, plancher, garanti) {
  const haut = monteAu(rarete, plancher);
  if (!garanti) return game.tireButin(haut, alea);
  const p = RANGS.indexOf(plancher);
  for (let k = RANGS.indexOf(haut); k >= p; k--) {
    const piece = game.tireButin(RANGS[k], alea);
    if (piece) return RANGS[k] === haut ? piece : { ...piece, repli: haut };
  }
  return null;
}

const crimson = new Realm({
  tireObjet: (r, a, garanti) => tireAuMoins(r, a, PLANCHER_CRIMSON, garanti),
  /* C'est POUR ca que la carte existe. Sans ce drapeau, la porte rouge menait
     a un monde de combat un peu plus genereux ou l'on se croisait sans
     pouvoir rien faire — et les tirs passaient au travers, ce qui se lit
     comme une panne et non comme une regle. */
  pvp: true,
});

/* ---- LA TABLE DES MONDES OUVERTS ----
 * Une cle, une simulation. `realmDe` et `tousLesMondes` la lisent ; aucune des
 * deux ne connait le nom d'un monde. Une troisieme carte est une ligne ici, et
 * rien d'autre — c'est le meme principe que la table DONJONS de monde.js.
 *
 * `defaut` est la cle du monde ou l'on atterrit quand personne n'a rien dit :
 * une socket d'avant ce deploiement, un message sans champ `monde`, un monde
 * dont la cle a disparu. Elle ne peut pas etre absente de la table. */
/* ==================== LA TROISIEME PORTE ====================
 *
 * SWOGE +18. Meme butin que le monde ouvert, pas de PvP — sur ces deux
 * points-la, rien n'a change.
 *
 * ---- ET MAINTENANT ELLE A UN SOL A ELLE ----
 *
 * Elle n'en avait pas. La porte ouvrait bien une simulation A PART, mais
 * posee sur la GEOGRAPHIE du monde ouvert : les rochers tires au sort, les
 * cent soixante creatures des anneaux, la lave au centre. Le proprietaire y
 * entrait et se retrouvait « dans un monde avec du combat », avec les memes
 * monstres et les memes rochers qu'il venait de quitter. La porte promettait
 * un ailleurs et rendait le meme endroit.
 *
 * `plan` est tout ce qu'il fallait : `Realm` sait deja qu'un monde qui en a un
 * prend SES blocs, SA population et SON point d'arrivee, et qu'il ne se
 * repeuple jamais. Ce que la ville met dedans — des rues, des pates de
 * maisons, aucune creature — est ecrit dans `monde.js`, avec le reste de la
 * geographie.
 *
 * ---- UN PLAN NE FAIT PAS UN DONJON ----
 *
 * Un donjon est une simulation TEMPORAIRE, ouverte par une porte, rangee dans
 * la table `donjons`, et qu'on quitte par la porte du sas. La ville est un
 * monde ouvert permanent qui se trouve avoir une forme. Les deux ont un plan ;
 * ce n'est pas ce qui les separe, et rien ici ne doit faire comme si.
 *
 * Ce qui existait deja, et qui reste le vrai travail : c'est une
 * SIMULATION A PART. Deux mondes aux memes coordonnees separes par un
 * drapeau auraient demande de verifier ce drapeau dans les six boucles de
 * combat, et un oubli aurait fait toucher quelqu'un d'un autre monde, en
 * silence. Ses monstres, ses joueurs, ses sacs et ses portes de donjon sont
 * les siens des la premiere ligne.
 *
 * LA PORTE NE GARDE RIEN POUR L'INSTANT, et c'est tenable tant que la carte
 * est un chantier vide : il n'y a rien derriere dont il faille tenir un
 * mineur ecarte. Le jour ou du contenu adulte y arrive, cette ligne-ci n'est
 * plus suffisante — l'age doit alors etre une propriete du COMPTE, verifiee
 * ici, pas une case cochee dans la page. Un controle qui vit dans le
 * navigateur n'est pas un controle : il se retire avec la console.
 */
const plus18 = new Realm({
  tireObjet: (r, a, garanti) => (garanti ? game.tireButinGaranti(r, a) : game.tireButin(r, a)),
  /* SANS TIRAGE. `planDeVille` n'attend pas `Math.random` en repli : il repart
     sur le germe de la ville. C'est voulu — une ville est un LIEU, et un lieu
     dont les rues changeraient a chaque redemarrage du serveur ne serait pas
     un lieu. Voir `hasardSeme` dans monde.js. */
  plan: monde.planDeVille(),
});

const MONDES = new Map([['ouvert', realm], ['crimson', crimson], ['plus18', plus18]]);
const MONDE_DEFAUT = 'ouvert';
/** La cle d'un monde ouvert demande, ou celle du monde par defaut. */
function cleDeMonde(v) {
  return MONDES.has(v) ? v : MONDE_DEFAUT;
}
/** Le monde ouvert d'une socket — celui d'ou elle vient, donjon mis a part. */
function mondeOuvertDe(ws) {
  return MONDES.get(cleDeMonde(ws && ws.monde));
}

const realmClients = new Set();
/* Depuis quand un joueur n'a pas annonce sa position : c'est ce delai qui
   sert de `dt` a la borne de vitesse. Le mesurer ici plutot que de faire
   confiance a un `dt` envoye par le client est tout l'interet de la borne. */
const realmDernierMouv = new Map();

/* ==================== LES DONJONS ====================
 *
 * Chaque porte FRANCHIE ouvre sa propre simulation. Pas chaque porte POSEE :
 * dix portails au sol qui n'interessent personne ne coutent rien de plus que
 * dix entrees dans une liste. La simulation nait au premier joueur qui entre,
 * et elle meurt quand le dernier sort.
 *
 * ---- pourquoi une simulation, et pas un etage du monde ----
 *
 * C'est explique au long dans le constructeur de Realm. En deux lignes : les
 * donjons vivent tous aux MEMES coordonnees, et un numero d'etage aurait du
 * etre verifie dans les six boucles de combat. Un oubli aurait fait toucher
 * une creature d'un autre donjon, en silence. Ici l'isolation est une
 * structure, pas une verification.
 *
 * ---- ce qu'on garde ----
 *
 * `donjons` : id -> { id, realm, nom, porte, retour }. `retour` est l'endroit
 * du MONDE ou l'on ressort — la ou la porte s'est ouverte. On le garde ici et
 * pas dans le portail : le portail se referme au bout de ses trois minutes, et
 * il ne doit pas emporter la sortie de ceux qui sont dedans.
 */
const donjons = new Map();
let donjonSuivant = 1;
/* Vingt-quatre au plus. Le processeur n'est pas la limite — un donjon coute
   moins d'un dixieme de milliseconde par tour — mais chaque simulation
   multiplie le nombre d'evenements a distribuer, et la distribution balaie
   toutes les sockets. Au-dela de vingt-quatre c'est ce balayage qu'il faudrait
   reparer d'abord ; le plafond est donc pose la, et pas plus haut, pour que la
   panne arrive comme un refus lisible plutot que comme un serveur qui rame
   sans raison. */
const DONJONS_MAX = 24;

/* La simulation dans laquelle vit une socket. Le monde ouvert par defaut :
   `ws.donjon` n'existe que le temps d'un donjon, et une socket dont le donjon
   a ete detruit retombe donc naturellement dans le monde. */
function realmDe(ws) {
  if (!ws || !ws.donjon) return mondeOuvertDe(ws);
  const d = donjons.get(ws.donjon);
  /* Le donjon a disparu sous les pieds : on retombe dans le monde ouvert d'ou
     l'on venait, pas dans « le » monde ouvert. Retomber toujours dans le monde
     vert aurait TELEPORTE hors du monde rouge quiconque etait dans un donjon
     ouvert depuis la-bas, sans un message. */
  return d ? d.realm : mondeOuvertDe(ws);
}

/* Tous les mondes qui tournent, le monde ouvert en tete. Une seule liste : la
   boucle de jeu, le repeuplement et la diffusion d'etat la parcourent toute, et
   un donjon oublie par l'une des trois serait un donjon ou les creatures ne
   bougent pas, ou l'on ne voit rien. */
function tousLesMondes() {
  const out = [...MONDES.values()];
  for (const d of donjons.values()) out.push(d.realm);
  return out;
}

/*
 * ==================== A QUI PART CE QUI SE PASSE ICI ====================
 *
 * Deux entonnoirs, et deux seulement.
 *
 * `versLeMonde` : a tous ceux qui vivent dans la simulation `R`. Le test
 * `realmDe(c) === R` etait recopie a chaque endroit qui en avait besoin —
 * l'ouverture d'un portail, l'appel du boss — et chaque copie etait une
 * occasion d'ecrire `realm` en dur a la place de `R`. Ce defaut-la est deja
 * arrive : une porte ouverte dans le monde rouge s'annoncait a ceux du monde
 * vert, qui couraient vers un endroit ou il n'y a rien.
 *
 * `versLePublicDe` : a ceux qui voient DEJA bouger cette socket, et a elle.
 * C'est la seule definition de « public » qu'on puisse tenir, parce qu'elle
 * n'en est pas une nouvelle : elle est deduite de la diffusion des positions,
 * qui existe deja. Une liste de destinataires calculee autrement finirait par
 * ne plus dire la meme chose que les deplacements — et le jour ou elle
 * diverge, on entend quelqu'un qu'on ne voit pas, ou l'inverse.
 *
 * Une socket qui n'est ni dans un monde ni dans le hall n'a pas de public :
 * personne ne la voit bouger, donc personne ne l'entend. Il n'y a rien a
 * decider la, c'est la meme regle appliquee a un cas vide.
 */
function versLeMonde(R, obj) {
  /* `obj` peut etre une FONCTION du destinataire. Un seul message des portails
     depend de qui le lit — `mien` — et sans cette forme il aurait fallu soit
     une deuxieme boucle a cote, soit envoyer le meme objet a tous et laisser
     chacun deviner si la porte est la sienne. La premiere rouvre la porte au
     defaut qu'on vient de fermer ; la seconde ment au joueur qui l'a ouverte. */
  const parLecteur = typeof obj === 'function';
  const fige = parLecteur ? null : JSON.stringify(obj);
  for (const c of realmClients) {
    if (c.readyState !== 1 || realmDe(c) !== R) continue;
    c.send(parLecteur ? JSON.stringify(obj(c)) : fige);
  }
}
function versLePublicDe(ws, obj) {
  if (realmClients.has(ws)) return versLeMonde(realmDe(ws), obj);
  if (nexusClients.has(ws)) {
    const s = JSON.stringify(obj);
    for (const c of nexusClients) if (c.readyState === 1) c.send(s);
  }
}

/*
 * ==================== CE QU'EST UN MONDE, DIT UNE FOIS ====================
 *
 * Le message d'entree decrit un monde : sa taille, ses anneaux, ses armes, ses
 * especes, ses blocs, ses salles. Il etait ecrit en toutes lettres dans la
 * route `realmJoin`, ce qui allait tant qu'il n'y avait qu'une facon d'entrer
 * quelque part.
 *
 * Il y en a deux depuis qu'un portail existe. Le recopier aurait mis deux
 * descriptions de monde dans le meme fichier, et le jour ou l'une gagne un
 * champ — une nouvelle table, un nouveau chiffre a dessiner — l'autre ne
 * l'aurait pas. Le donjon se serait mis a manquer d'une chose que le monde a,
 * sans que rien ne le dise : la page aurait dessine du vide a un endroit ou
 * elle dessine quelque chose ailleurs, et l'on aurait cherche le defaut dans
 * le dessin.
 *
 * `R` est la simulation ou l'on entre, `j` le joueur qui vient d'y naitre,
 * `plan` le plan du donjon quand c'en est un. Ce qui differe entre un monde et
 * un donjon tient en trois lignes, en bas.
 */
function messageEntree(R, j, plan, carte) {
  return {
    type: 'realmEntre',
    /* ---- QUELLE CARTE ----
     * Le champ `monde` juste en dessous porte deja les DIMENSIONS ; celui-ci
     * porte l'identite. Deux mondes ouverts ont exactement la meme geometrie
     * et le meme sol : sans un nom, la page ne peut pas dire ou l'on est, et
     * le joueur qui a franchi la porte rouge verrait une carte verte.
     * Un donjon n'a pas de carte a lui : il appartient au monde ouvert d'ou
     * l'on est entre, et c'est cette cle-la qu'on lui envoie. */
    carte: carte || null,
    monde: { w: monde.MONDE.w, h: monde.MONDE.h, tuile: monde.TUILE },
    anneaux: plan ? plan.anneaux : monde.ANNEAUX,
    centre: monde.CENTRE,
    armes: monde.ARMES, especes: monde.MONSTRES,
    /* La table des pouvoirs part a l'entree, comme celle des armes : le client
       doit pouvoir ecrire « 60 MP » sur le bouton sans connaitre le chiffre par
       coeur. */
    pouvoirs: monde.POUVOIRS,
    /* La duree de la paralysie part avec le reste : la page dessine un anneau
       qui se referme, et elle a besoin du total pour savoir ou il en est. Un
       chiffre en dur cote page finirait par ne plus etre celui que le serveur
       applique. */
    paralysie: monde.PARALYSIE,
    /* La table complete des etats : la page a besoin du facteur de
       ralentissement pour freiner elle-meme, et des durees pour dessiner ce qui
       reste. Un chiffre ecrit cote page finirait par ne plus etre celui qu'on
       subit. */
    effets: monde.EFFETS,
    /* La regle des sacs part avec le reste : la page dessine la minute qui
       s'ecoule et le halo de ramassage. Sans ces chiffres elle les inventerait,
       et elle finirait par promettre un rayon que le serveur n'accorde pas — le
       pire des mensonges, celui qui donne l'impression d'un defaut. */
    sac: monde.SAC,
    /* La regle des portails, pour la meme raison : la page dessine le halo
       d'entree et le compte a rebours de la porte. */
    portail: monde.PORTAIL,
    /* ---- OU COMMENCE CHAQUE PLANCHE DE MUR ----
     * `t` designe la planche d'un bloc : en dessous de MUR_BASE c'est un
     * rocher, au-dela le mur de ruine, au-dela encore le mur de donjon. La page
     * portait ces bornes en dur, ce qui allait tant qu'il n'y en avait qu'une.
     * A deux, ce sont deux nombres a tenir d'accord de part et d'autre du
     * reseau — et le desaccord serait MUET : le donjon se serait dessine avec
     * la pierre des salles gardees, sans que rien ne plante pour le dire. */
    murs: { base: monde.MUR_BASE, donjon: monde.MUR_DONJON,
            /* La quatrieme bande : au-dela, `t` designe un OBJET de decor et
               plus un mur. Meme raison que les deux autres bornes — deux
               nombres tenus d'accord de part et d'autre du reseau finissent
               par ne plus l'etre, et le desaccord serait muet. */
            decor: monde.MUR_DECOR },
    /* Quelle planche de mur pour CE donjon. Le plan la porte deja ; on la
       remonte au client plutot que de lui faire deduire la texture du nom du
       donjon — deux tables a tenir d'accord, et la troisieme cave aurait ses
       murs dans une seule des deux. */
    mur: (plan && plan.mur) || undefined,
    /* Et quelle planche d'OBJETS. Comme `sol` et `mur` : la page recoit le
       nom, elle ne le deduit pas de celui du donjon. */
    decor: (plan && plan.decor) || undefined,
    /* Et quelles PLANCHES D'EFFETS : les cercles au sol, l'onde qui reste
       apres le coup, et ce qui tombe du ciel quand un boss fait pleuvoir.
       Meme regle que les trois champs au-dessus — le nom voyage, il ne se
       devine pas. Absent, la page garde la paire de donjon.

       ---- ET IL NE S'APPELLE PAS `effets` ----
       Il s'est appele comme ca pendant une version, et `effets` etait DEJA
       pris trente lignes plus haut par la table des etats (paralysie,
       ralentissement, brulure). Deux cles du meme nom dans un meme objet :
       JavaScript garde la derniere, en silence. La table des etats
       disparaissait donc de l'accueil pour TOUT LE MONDE — les anneaux de
       decompte sous le personnage ne se dessinaient plus nulle part — et
       dans l'arene, ou ce champ vaut une chaine, la page lisait
       `'arene'.paralyse.duree` et la boucle de dessin mourait a chaque
       image. Un nom qui decrit ce que le champ EST, et pas la categorie a
       laquelle il appartient, n'aurait jamais pu entrer en collision. */
    planchesFx: (plan && plan.planchesFx) || undefined,
    /* ---- LES BLOCS, UNE FOIS ----
       Ils ne bougent jamais : les renvoyer dix fois par seconde dans l'etat du
       monde serait deux cent quarante entrees rendues a l'identique, pour rien.
       La page ne peut pas les redeviner — elle n'a pas le meme hasard — et un
       desaccord se verrait tout de suite : on marcherait dans un rocher, ou
       l'on serait arrete par du vide. */
    obstacles: R.obstacles,
    /* Les SALLES, pour que la page pose leurs dalles. Elles ne bougent pas non
       plus, et le sol qu'elles remplacent est ce qui les rend visibles de
       loin — on sait ce qu'on approche avant d'y etre. */
    salles: R.salles.map((s) => ({
      i: s.i, x: s.x, y: s.y, cote: s.cote,
      porte: s.porte, butin: s.butin })),
    /* L'ORDRE des stats, parce que c'est celui des colonnes de
       objets/potions_stat.webp : rouge = hp, bleue = mp, epee = att, bouclier =
       def, ailes = spd, verte = dex, coeur = vit, oeil = wis. La page dessine la
       bonne fiole en cherchant l'index de la stat dans cette liste. L'ecrire en
       dur la-bas aurait fait deux ordres a garder d'accord, et le desaccord
       serait silencieux : une potion de defense sous l'image d'une potion de
       vitesse. */
    stats: personnages.STATS,
    /* ---- ET LES TROIS LIGNES QUI FONT UN DONJON ----
     * `donjon` porte son nom : c'est ce seul champ qui dit a la page qu'elle
     * est DEDANS — la ligne d'accueil parle alors de la porte par laquelle on
     * repartira, et les planches de zone passent a celles du donjon.
     * `tuiles` est sa forme exacte, et `sortie` la porte de retour.
     *
     * ---- AVOIR UN PLAN NE SUFFIT PLUS ----
     * Ce champ valait `plan.nom` des qu'un plan existait, ce qui etait juste
     * tant que seuls les donjons en avaient un. La ville en a un aussi, et
     * c'est un monde ouvert : elle aurait annonce « you are deep in the
     * ville », avec une phrase qui promet une porte de retour qui n'existe
     * pas. Ce qui fait un donjon, c'est justement cette porte — on y est
     * ENTRE depuis un monde, on en RESSORT par le sas. C'est donc `sortie`
     * qui tranche, et pas la simple presence d'une forme. Une seule source :
     * le plan qui nomme une porte est celui d'un dedans. */
    donjon: (plan && plan.sortie) ? plan.nom : null,
    tuiles: plan ? plan.tuiles : null,
    /* ---- ET LA PALETTE DE LEURS SOLS ----
     * Une tuile de carte de joueur porte un troisieme nombre : l'INDICE de son
     * sol dans cette liste. Absente pour tout le reste — un donjon a un seul
     * sol, et la page retombe alors sur l'anneau, comme avant. */
    sols: (plan && plan.sols) || null,
    /* Les plaques de braise partent avec la forme du donjon : la page les
       DESSINE et le serveur les fait bruler a partir de la MEME liste. Deux
       listes auraient fini par ne plus decrire le meme sol, et le joueur
       aurait pris feu sur de la pierre. */
    braises: plan ? plan.braises : null,
    /* ---- LES PORTES QUI OUVRENT SUR UNE SALLE ----
     * Elles arrivent AVEC le plan, une fois, comme les blocs : une porte ne
     * bouge pas, et la renvoyer dix fois par seconde dans l'etat du monde
     * serait des octets payes toute la partie pour dire la meme chose.
     * La page ne peut pas les redeviner — elle n'a ni le semis ni la table
     * des facades — et si elle essayait, le desaccord serait muet : un
     * batiment qu'on pousse et qui ne s'ouvre pas.
     * `null` quand le plan n'en nomme aucune, comme `tuiles` et `braises`
     * juste au-dessus : un donjon n'a pas de vitrine. */
    portes: (plan && plan.portes) || null,
    sortie: plan ? plan.sortie : null,
    moi: { x: Math.round(j.x), y: Math.round(j.y),
           pv: j.pv, pvMax: j.pvMax,
           mp: j.mp, mpMax: j.mpMax,
           pouvoir: j.pouvoir || null,
           /* Sa vitesse des l'entree : sans elle, la page court a 260 pendant
              la fraction de seconde qui precede le premier `realmEtat`, et un
              personnage lent se fait ramener en arriere des son premier pas. */
           v: Math.round(j.vitesse),
           famille: j.famille },
  };
}

/* Un donjon vide n'a plus de raison d'exister. On le detruit au tour SUIVANT
   plutot qu'a l'instant ou le dernier joueur sort : `pas()` est en train de
   parcourir la liste quand la sortie arrive, et retirer une entree d'une liste
   qu'on parcourt est la facon la plus courante de sauter la suivante. */
function fermeLesDonjonsVides() {
  for (const [id, d] of donjons) {
    if (d.realm.joueurs.size === 0) donjons.delete(id);
  }
}

/* ------------------------------------------------------- le debit d'entree
 *
 * Une socket peut envoyer aussi vite que le reseau le permet, et rien ne l'en
 * empechait : le seul garde-fou etait la TAILLE d'un message, pas leur
 * nombre. Or Node n'a qu'un fil d'execution — quelques centaines de messages
 * par seconde suffisent a ne plus servir personne, et trois lignes dans une
 * console de navigateur suffisent a les envoyer.
 *
 * Un seau a jetons : vingt messages par seconde en regime, quarante en
 * reserve pour les rafales normales — cliquer vite au Plinko, poser dix
 * jetons d'affilee. Au-dela on ignore ; tres au-dela on ferme, parce qu'a ce
 * stade ce n'est plus un joueur presse.
 */
const DEBIT_PAR_SEC = parseInt(process.env.DEBIT_PAR_SEC || '20', 10);
const DEBIT_RESERVE = parseInt(process.env.DEBIT_RESERVE || '40', 10);
const DEBIT_ROMPT = 400;               // messages refuses avant de fermer

function autorise(ws) {
  const t = Date.now();
  if (ws.jetons === undefined) { ws.jetons = DEBIT_RESERVE; ws.jetonsT = t; ws.refuses = 0; }
  ws.jetons = Math.min(DEBIT_RESERVE, ws.jetons + ((t - ws.jetonsT) / 1000) * DEBIT_PAR_SEC);
  ws.jetonsT = t;
  if (ws.jetons < 1) {
    ws.refuses++;
    /* On le dit UNE FOIS : un message d'erreur par message refuse doublerait
       le trafic qu'on essaie justement de reduire. */
    if (ws.refuses === 1) send(ws, { type: 'error', error: 'slow down' });
    if (ws.refuses > DEBIT_ROMPT) { try { ws.close(1008, 'too many messages'); } catch (e) {} }
    return false;
  }
  ws.jetons -= 1;
  if (ws.refuses) ws.refuses = 0;
  return true;
}

function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }
/* ---- le guichet du mode entrainement ----
 * Ces trois fonctions vivent ici, au niveau du module, et pas dans le
 * gestionnaire de messages : elles y servent AVANT d'y etre ecrites (le coup du
 * Connect 4 est traite plus haut que le bloc entrainement), et une `const`
 * flechee declaree plus bas leverait une ReferenceError a l'execution — une
 * panne qui ne se voit ni a la lecture ni au demarrage, seulement au premier
 * coup joue.
 *
 * Le nom du message est celui que la page attend deja : le Connect 4 parle
 * `p4Match`, les cinq autres `duelMatch`. */
function entMsg(jeu) { return jeu === 'p4' ? 'p4Match' : 'duelMatch'; }
function entRepond(ws, jeu, prime) {
  const o = { type: entMsg(jeu), match: game.entrainementEtat(ws.addr, Date.now()) };
  /* La prime a bouge le solde : on le renvoie dans le MEME message. Les pages
     lisent `balance` sur `p4Match` / `duelMatch` depuis toujours — c'est comme
     ca que le gain d'une table payante s'affiche — donc le chiffre en haut de
     l'ecran se met a jour tout seul, sans un mot de code en plus. */
  if (prime) { o.prime = prime; o.balance = game.balanceStr(ws.addr); }
  send(ws, o);
}
/** La table d'entrainement de CE joueur, si l'identifiant recu est le sien.
    C'est ce test qui aiguille un coup vers l'entrainement plutot que vers une
    table payante — et comme il compare a la table du joueur lui-meme, personne
    ne peut jouer sur celle d'un autre. */
function entSienne(ws, id) {
  if (!ws.addr || !id) return null;
  const t = game.entrainement.mienne(ws.addr);
  return t && String(t.id) === String(id) ? t : null;
}

function toAddr(addr, obj) { const set = byAddr.get(addr); if (set) for (const ws of set) send(ws, obj); }
function broadcast(obj) { const s = JSON.stringify(obj); for (const ws of clients) if (ws.readyState === 1) ws.send(s); }

/* ==================== LA LISTE DES PARIS, ET SA MISE A JOUR ====================
 *
 * UN SEUL ENDROIT construit `parisListe` : la reponse a la demande de la page,
 * et la liste repoussee quand le catalogue change. `commun` (tout sauf les
 * paris du joueur) se calcule une fois pour toutes les sockets.
 *
 * ---- POURQUOI LA REPOUSSER (11/10/2026) ----
 * Le serveur vend la cote du catalogue en memoire au moment du pari ; la page
 * ne demandait la liste qu'a la connexion. Apres un import qui change une
 * cote, une page ouverte montrait l'ancienne et le ticket portait la nouvelle.
 * Le plafond de l'Elo au prix du marche (PARIS_ELO_PLAFOND_MARCHE) rend
 * l'ecart grand : relecture du 11/10, 3,51 montre et 1,95 vendu, des la pose
 * de la variable (les pages se reconnectent en 3 s et lisent le catalogue
 * d'avant l'import). Quand le TEXTE du catalogue recharge a change
 * (`paris.surChange` : l'import periodique, celui du demarrage, POST
 * /paris/import), la liste repart vers chaque socket qui l'a demandee — les
 * pages de paris (swogebet.html, swogesports.js) traitent deja une liste
 * qu'elles n'ont pas demandee, et le bulletin suit ses cotes. Une socket qui
 * ne l'a jamais demandee (les autres jeux) ne recoit rien. Il reste la
 * latence d'un message entre le rechargement et l'ecran : le ticket dit
 * toujours la cote vendue. */
function parisListeCommun(t) {
  return { type: 'parisListe',
           sports: paris.catalogue().sports,
           matchs: avecDirect(game.parisOuverts(t)),
           /* Ce qui se joue MAINTENANT : ferme aux paris, mais
              c'est justement l'instant ou le score compte. */
           directs: enDirect(t),
           /* Quand un sport sans rencontre revient. Un onglet
              vide sans un mot se lit comme un site casse. */
           reprises: directCache.reprises,
           min: cfg.PARI_MIN, max: cfg.PARI_MAX,
           jambesMax: cfg.PARI_JAMBES_MAX, gainMax: cfg.PARI_GAIN_MAX };
}
function parisListePour(ws, commun) {
  return Object.assign({}, commun, { mesParis: ws.addr ? game.mesParis(ws.addr, 40) : [] });
}
paris.surChange(() => {
  let commun = null;
  for (const ws of clients) {
    if (!ws.parisListe || ws.readyState !== 1) continue;
    try { send(ws, parisListePour(ws, commun || (commun = parisListeCommun(Date.now())))); } catch (e) { /* jamais bloquant */ }
  }
});

/* ================== LE CONTRAT DE FIL DES SALLES A ECRAN ==================
 *
 * UN SEUL ENDROIT construit ce qui part aux pages, et le `hello` s'en sert
 * aussi. Deux constructions — une pour l'arrivee, une pour la diffusion —
 * auraient fini par ne plus dire la meme chose, et le symptome aurait ete
 * « la salle est juste quand je recharge, fausse quand je ne recharge pas ».
 *
 * `salles` est une LISTE, pas un objet range par cle : la page met la salle ou
 * le joueur se tient en tete, puis « les autres dans l'ordre ou le serveur les
 * annonce ». Cet ordre fait partie du contrat, et l'ordre des cles d'un objet
 * n'en est pas un. Chaque entree porte sa cle, son NOM LISIBLE et ses seances,
 * pour que la page n'ait aucune chaine ecrite chez elle.
 *
 * ---- ACCOMMODATION DATEE 2026-08-23 : `cinemas` ----
 *
 * La page EN SERVICE ne lit que `cinemas`, la galerie du cinema, et une autre
 * main est en train de la refaire. Retirer ce champ aujourd'hui viderait le
 * cinema pour tout le monde entre les deux deploiements — sans erreur, et sans
 * que rien ne le dise. Il part donc en double le temps que la page rattrape,
 * et il s'en va le jour ou elle lit `salles`.
 */
function filSalles() {
  return { salles: game.sallesFil(), cinemas: game.galerieHeritee() };
}
function diffuseSalles() { broadcast(Object.assign({ type: 'cinema' }, filSalles())); }

/**
 * Un encaissement au Crash part a tout le monde — c'est ce qui fait le sel du
 * jeu : on voit les autres sortir pendant qu'on tient. Le SOLDE, lui, ne
 * regarde que son proprietaire, donc il ne voyage que vers lui.
 */
function crashDiffuse(ev) {
  /* La copie publique ne porte ni solde ni coffre : voir retraitPublic (crash.js). */
  const publique = require('./crash').retraitPublic(ev);
  broadcast({ ...publique, name: game._p(ev.addr).name });
  toAddr(ev.addr, { type: 'crashRetrait', ...ev, moi: true });
  /* `ev.jeton` est pose par game._crediteRetrait ; seule la copie publique
     (retraitPublic) le retire. Sans lui, un encaissement $SWOGEBET partait
     sur le canal en « $SWOGE » (bug corrige le 11/10/2026). */
  notifyTableWin(ev.addr, 'crash', { net: ev.net, staked: ev.mise, payout: ev.payout,
                                     note: `${ev.multi.toFixed(2)}× cash out` }, ev.jeton);
}


/* ---- connect 4 ----
 * Une partie n'interesse que ses deux joueurs : on pousse l'etat aux DEUX, pas
 * a tout le monde. Le vestibule, lui, est public — c'est ce qui permet de
 * trouver une table.
 */
/* La fin d'une partie : « finie » se lit au meme endroit pour les trois
   jeux, c'est le module du Connect 4 qui porte les phases. */
const DUEL_FINIE = require('./puissance4').FINIE;

function p4Pousse(partie, reglement) {
  const etat = game.p4Etat(partie.id, Date.now());
  for (const a of partie.joueurs) {
    if (!a) continue;
    toAddr(a, { type: 'p4Match', match: etat, balance: game.balanceStr(a),
                reglement: reglement || null });
  }
  /* Le Connect 4 a son propre chemin de diffusion : sans cette ligne il
     apparaitrait bien dans la liste des parties en cours, mais le plateau du
     spectateur se figerait a l'instant ou il commence a regarder. Ni solde ni
     reglement : ce n'est pas son argent. */
  duelSpectateurs(partie.id, { type: 'duelWatch', match: etat, fini: partie.phase === DUEL_FINIE });
  /* Une partie terminee doit SORTIR de la liste des parties en cours. Sans
     ca elle y reste jusqu'a ce qu'un autre evenement rafraichisse le
     vestibule, et on propose de regarder une partie deja jouee. */
  if (partie.phase === DUEL_FINIE) diffuseTousDuels();
  if (reglement && partie.gagnant) {
    const gagnant = partie.adresseGagnante();
    notifyTableWin(gagnant, 'p4', { net: reglement.gain - partie.mise,
      staked: partie.mise, payout: reglement.gain,
      note: `beat ${game._p(partie.joueurs[partie.gagnant === 1 ? 1 : 0]).name}` });
  }
}
function p4DiffuseLobby() {
  broadcast({ type: 'p4Lobby', tables: game.p4Lobby() });
  diffuseTousDuels();
}

/*
 * TOUTES les tables qui attendent un adversaire, jeux confondus.
 *
 * Le vestibule de chaque page ne montre que son propre jeu — c'est ce qu'on
 * veut quand on est deja sur une page. Mais une table ouverte au morpion
 * n'est vue par personne tant que quelqu'un n'ouvre pas la page du morpion,
 * et une table que personne ne voit ne trouve pas d'adversaire. Ce flux-la
 * part a tout le monde, sur toutes les pages.
 */
/* Les tables qui ATTENDENT, et celles qui SE JOUENT. A quatre heures du
   matin la premiere liste est vide et la seconde ne l'est pas forcement :
   une bulle qui ne montrerait que l'attente ferait paraitre le site mort
   alors qu'une partie est en cours. */
function tousDuels() {
  return { type: 'duelsTous', tables: game.duelLobby(null), enCours: game.duelsEnCours(null) };
}
function diffuseTousDuels() { broadcast(tousDuels()); }

/*
 * Le morpion et les dames parlent le MEME protocole que le Connect 4, sous
 * d'autres noms de messages. Deux raisons de ne pas avoir simplement ajoute
 * un champ aux messages `p4*` : la page du Connect 4 est deja en service et
 * lit `tables` sans regarder de quel jeu il s'agit — elle afficherait les
 * tables de morpion —, et un vestibule par jeu est de toute facon ce que
 * chaque page veut.
 */
const NOM_DUEL = { p4: 'Connect 4', mp: 'Tic-Tac-Toe', dm: 'Checkers',
                   mf: 'Ghost Tic-Tac-Toe', dc: 'Last Number' };
/* Les duels que la page peut demander. Une LISTE, pas une cascade de « dm ou
   sinon mp » : le troisieme jeu passait silencieusement pour un morpion, et
   c'est le genre de defaut qui se decouvre en jouant, pas en lisant. */
const DUELS_OUVERTS = ['mp', 'dm', 'mf', 'dc'];
const duelDemande = (v) => (DUELS_OUVERTS.indexOf(String(v)) >= 0 ? String(v) : 'mp');
/* Les sockets qui REGARDENT une partie sans y jouer. Un spectateur n'existe
   pas pour la partie : il ne mise pas, ne joue pas, et sa presence ne change
   rien au deroulement. Il recoit simplement le meme etat que les joueurs. */
function duelSpectateurs(id, msg) {
  const s = JSON.stringify(msg);
  for (const ws of clients)
    if (ws.duelWatch === id && ws.readyState === 1) ws.send(s);
}

/* Une phrase dite a la table part aux DEUX joueurs et a ceux qui regardent :
   c'est ce qui fait qu'on joue contre une personne et non contre un serveur.
   Elle ne part jamais a qui a coupe le son. */
function duelDiffusePhrase(partie, dit) {
  const msg = { type: 'duelDit', match: partie.id, joueur: dit.joueur, id: dit.id,
                emote: dit.emote, texte: dit.texte, nom: dit.nom };
  const s = JSON.stringify(msg);
  const orateur = partie.joueurs[dit.joueur - 1];
  for (const ws of clients) {
    if (ws.readyState !== 1) continue;
    /* Couper le son, c'est faire taire l'AUTRE. Celui qui parle voit toujours
       ce qu'il vient de dire, sans quoi il croirait que rien n'est parti. */
    if (ws.duelMute && ws.addr !== orateur) continue;
    const joue = ws.addr && partie.joueurs.indexOf(ws.addr) >= 0;
    if (joue || ws.duelWatch === partie.id) ws.send(s);
  }
}

function duelPousse(partie, reglement) {
  const t = Date.now();
  /* UN ETAT PAR DESTINATAIRE. Un seul etat diffuse a tout le monde mettrait
     le nombre cache de l'adversaire dans la page d'en face — au Dernier
     Chiffre, ca donne la partie au second a choisir. Les autres jeux rendent
     exactement le meme objet quel que soit le lecteur ; ca ne coute donc rien
     la ou ce n'est pas necessaire. */
  for (const a of partie.joueurs) {
    if (!a) continue;
    toAddr(a, { type: 'duelMatch', match: game.duelEtat(partie.id, t, a),
                balance: game.balanceStr(a), reglement: reglement || null });
  }
  /* Le spectateur ne recoit NI solde NI reglement : ce n'est pas son argent,
     et lui envoyer un solde le ferait afficher a la place du sien. Il ne
     recoit pas non plus les choix caches — la vue sans destinataire est la
     plus pauvre, et c'est le bon defaut. */
  const etat = game.duelEtat(partie.id, t);
  duelSpectateurs(partie.id, { type: 'duelWatch', match: etat, fini: partie.phase === DUEL_FINIE });
  if (partie.phase === DUEL_FINIE) diffuseTousDuels();
  if (reglement && partie.gagnant) {
    const gagnant = partie.adresseGagnante();
    notifyTableWin(gagnant, partie.jeu || 'p4', { net: reglement.gain - partie.mise,
      staked: partie.mise, payout: reglement.gain,
      note: `beat ${game._p(partie.joueurs[partie.gagnant === 1 ? 1 : 0]).name}` });
  }
}
function duelDiffuseLobby(jeu) {
  broadcast({ type: 'duelLobby', jeu, tables: game.duelLobby(jeu),
              enCours: game.duelsEnCours(jeu) });
  diffuseTousDuels();
}
function duelPousseInvites(addr, jeu) {
  toAddr(addr, { type: 'duelInvites', jeu, invites: game.duelInvitations(addr, Date.now(), jeu) });
}
/* Les revanches sont nominatives : elles ne passent pas par le vestibule
   public, il faut donc les pousser a la personne concernee. */
function p4PousseInvites(addr) {
  toAddr(addr, { type: 'p4Invites', invites: game.p4Invitations(addr, Date.now()) });
}

// ---- poker ----
// La salle ignore les sockets : elle previent par evenements, et c'est ici
// qu'on decide qui recoit quoi. Chaque socket regarde au plus une table
// (ws.pokerTable), et ne recoit que ses propres cartes.
const poker = new PokerRoom(game, {
  tables: cfg.POKER_TABLES,
  actionMs: cfg.POKER_ACTION_MS,
  idleHandsLimit: cfg.POKER_IDLE_HANDS,
  betweenHandsMs: cfg.POKER_BETWEEN_HANDS_MS,
  rakeBps: cfg.POKER_RAKE_BPS,
  onEvent: (tableId, ev) => {
    pokerToTable(tableId, { type: 'pokerEvent', table: tableId, event: ev });
    if (ev.type === 'handEnd' || ev.type === 'leave' || ev.type === 'idleKick' || ev.type === 'busted') {
      persistSoon();                       // des jetons ont bouge cote solde
    }
  },
});

function pokerViewers(tableId) {
  const out = [];
  for (const ws of clients) if (ws.pokerTable === tableId && ws.readyState === 1) out.push(ws);
  return out;
}
function pokerToTable(tableId, obj) { for (const ws of pokerViewers(tableId)) send(ws, obj); }
/** Envoie a chacun SA vue de la table (ses cartes, ses actions permises). */
function pokerPush(tableId) {
  for (const ws of pokerViewers(tableId)) {
    const snap = poker.snapshot(tableId, ws.addr);
    if (snap) send(ws, { type: 'poker', table: tableId, snapshot: snap, now: Date.now(),
                         balance: ws.addr ? game.balanceStr(ws.addr) : null });
  }
}
function pokerPushAll() { for (const id of poker.tables.keys()) pokerPush(id); }

/* La comparaison se fait en temps CONSTANT. Comparer deux chaines avec `===`
   s'arrete au premier caractere different : le temps de reponse raconte alors
   combien de caracteres sont justes, et une cle se devine lettre par lettre.
   Le cout est le meme, autant le faire correctement. */
function memeCle(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  if (x.length !== y.length) { try { crypto.timingSafeEqual(y, y); } catch (e) {} return false; }
  try { return crypto.timingSafeEqual(x, y); } catch (e) { return false; }
}

/* Et on ne laisse pas essayer indefiniment. Une cle de dix caracteres se
   devine en quelques heures a mille essais par seconde ; a dix essais par
   dix minutes, il faut des siecles. */
const essais = new Map();                  // ip -> { n, t }
const ESSAIS_MAX = 10, ESSAIS_FENETRE = 600000;
/* DERRIERE UN PROXY, toutes les requetes arrivent avec l'adresse du proxy.
   Compter dessus reviendrait a bloquer TOUT LE MONDE — le proprietaire
   compris — des qu'un inconnu essaie dix cles. On prend donc l'adresse
   transmise quand il y en a une. Elle est falsifiable, donc contournable :
   c'est assume. Ce qui protege vraiment, c'est la longueur de la cle ; ce
   compteur ne fait que ralentir, et il ne doit surtout pas se retourner
   contre celui qu'il protege. */
function qui(req) {
  const t = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return t || req.socket.remoteAddress || '?';
}
function bloque(req) {
  const ip = qui(req);
  const e = essais.get(ip);
  if (!e) return false;
  if (Date.now() - e.t > ESSAIS_FENETRE) { essais.delete(ip); return false; }
  return e.n >= ESSAIS_MAX;
}
/* ---- LE DEBIT DU SCAN ----
 * Une route publique sans cle doit etre incapable de faire saigner les
 * services qu elle interroge. Vingt scans par minute et par adresse IP :
 * largement de quoi regarder une liste de jetons a la main, bien trop peu
 * pour en balayer un annuaire. Compteur en memoire, remis a zero par fenetre
 * — il n a pas a survivre a un redemarrage. */
const carteScan = require('./carte_scan');
/* Les cartes deja dessinees. Un lien partage est demande une fois par robot
   et par reseau, parfois quatre fois en dix secondes. */
const CARTES = new Map();
/* Ou vit le site, et ou vit le serveur. Deux adresses differentes : l apercu
   pointe son image ICI et sa page LA-BAS. */
const SITE_URL = String(process.env.SITE_URL || 'https://swoleeswoge.dog').replace(/\/+$/, '');
const MOI_URL = String(process.env.PUBLIC_URL || 'https://web-production-220a3.up.railway.app').replace(/\/+$/, '');

const SCAN_PAR_MIN = Math.max(1, Number(process.env.SCAN_PAR_MIN || 20));

/* ---- LE DEBIT DU OSINT ----
 * Bien plus serre que celui du scan, et pour une raison qui n a rien a voir
 * avec nous : un scan de jeton lit NOTRE base, un releve de domaine envoie
 * une quinzaine de requetes CHEZ QUELQU UN D AUTRE. Cinq par minute et par
 * adresse : de quoi regarder des domaines a la main, trop peu pour balayer
 * une liste. Le releve est garde dix minutes — un partage ne refait pas le
 * travail sur le dos du site vise. */
const osint = require('./osint');
const osintNoyau = require('./osint_noyau');
const bugbounty = require('./bugbounty');
const repere = require('./repere');
const REPERES = repere.bancs();   /* les trois bancs pre-enregistres (chasse a l'edge, 04/10) */
/* Un agent IA par jeton lance (modele AgencyPad porte sur Robinhood Chain, 05/10) :
   registre persona + apercu + mur + compte X par jeton + ordonnanceur. */
const agentJeton = require('./agent_jeton');
const agentDemo = require('./agent_demo');
const agentFaits = require('./agent_faits');
const agentFeed = require('./agent_feed');
const agentHorloge = require('./agent_horloge');
const agentX = require('./agent_x');
const agentFuel = require('./agent_fuel');
/* Les garde-fous trader (etape 8b), EN PAPIER : pare-feu, policy, signer isole. */
const pareFeu = require('./pare_feu');
const policyArgent = require('./policy_argent');
const signerPapier = require('./signer_papier');
const traderPapier = require('./trader_papier');
/* 8c : le VRAI devis (lecture seule) et l executeur REEL (rachat-et-brule), pose INERTE :
   il refuse tant que le proprietaire n a pas donne le drapeau AGENT_TRADER_EXECUTE, la cle
   dediee AGENT_CLE (isolee de MIROIR_CLE) et le jeton d essai AGENT_TRADER_TOKEN_TEST. */
const agentDevis = require('./agent_devis');
const executeurReel = require('./executeur_reel');
const agentEsprit = require('./agent_esprit');
const agentModele = require('./agent_modele');
const agentMemoire = require('./agent_memoire');
const agentEvenements = require('./agent_evenements');
const agentMesure = require('./agent_mesure');
const agentTg = require('./agent_tg');
const agentCaisse = require('./agent_caisse');
/* L auto-financement du carburant depuis les frais (#6) : pur, injectable, essai par defaut. */
const agentFinance = require('./agent_finance');
/* Lancer un token sur Solana via Pump.fun (PumpPortal, non custodial : la page signe). */
const solanaPump = require('./solana_pump');
/* Le self-service du createur : il attache l agent de SON jeton sans cle admin,
   la preuve etant une signature + la lecture du createur on-chain (agent_createur). */
const agentCreateur = require('./agent_createur');
/* La liaison du compte X cote createur : tango OAuth 1.0a en mode PIN (agent_x_oauth). */
const agentXOAuth = require('./agent_x_oauth').cree({});
/* Les poignees de main X en cours : oauth_token -> { secret, token, createur, t }.
   Transitoire (quelques minutes), en memoire ; un redemarrage = on recommence. */
const X_EN_COURS = new Map();
const X_EN_COURS_TTL = 15 * 60e3;
function xEnCoursNettoie() { const t = Date.now(); for (const [k, v] of X_EN_COURS) if (t - v.t > X_EN_COURS_TTL) X_EN_COURS.delete(k); }
const REGISTRE_AGENTS = agentJeton.cree({});
const MUR_AGENTS = agentFeed.cree({});
const COMPTES_X = agentX.cree({});
/* Le bot Telegram par jeton : poste/epingle dans le groupe du jeton (miroir de X). */
const COMPTES_TG = agentTg.cree({});
const FUEL_AGENTS = agentFuel.cree({});
/* Le tresor (fonds investissables du jeton) et les garde-fous : argent EN PAPIER. */
const TRESOR_AGENTS = agentFuel.cree({ fichier: require('path').join(cfg.DATA_DIR, 'agent_tresor.json'), grantInitialUsd: 0 });
const POLICY_AGENTS = policyArgent.cree({});
const SIGNER_AGENTS = signerPapier.cree({});
/* L executeur REEL (8c), INERTE par defaut : sans AGENT_TRADER_EXECUTE=1 + AGENT_CLE + un
   jeton dans AGENT_TRADER_TOKEN_TEST, actif() est faux et la chaine reste 100 % papier.
   Meme actif, il refuse tant que l envoyeur on-chain n est pas cable (le dernier geste du
   proprietaire). On n y branche AUCUN envoyeur ici : rien ne peut depenser de crypto. */
const EXECUTEUR_REEL = executeurReel.cree({});
/* La memoire de chaque agent (continuite + anti-repetition). */
const MEMOIRE_AGENTS = agentMemoire.cree({});
/* Le cumul deja recu par la caisse de chaque agent (pour les paliers de la cascade). */
const CAISSE_RECU = agentFuel.cree({ fichier: require('path').join(cfg.DATA_DIR, 'agent_caisse_recu.json'), grantInitialUsd: 0 });
/* Le cout estime d une pensee (post) en dollars, et le plancher sous lequel l agent dort. */
const COUT_POST_USD = Number(process.env.AGENT_COUT_POST_USD || 0.005);
/* Les faits live d un agent, montes sur son pool/jeton (reutilise par l apercu ET l ordonnanceur).
   Chaque source est protegee dans agent_faits.recolte : une qui tombe n efface pas les autres. */
function faitsDAgent(agent) {
  const token = agent.token;
  return agentFaits.recolte(token, {
    marche: agent.pool ? (async () => { const r = await fetch('https://api.dexscreener.com/latest/dex/pairs/robinhood/' + agent.pool, { signal: AbortSignal.timeout(12000) }); const j = await r.json().catch(() => ({})); return j.pair || (j.pairs && j.pairs[0]) || null; }) : undefined,
    goplus: (async () => { const r = await fetch('https://api.gopluslabs.io/api/v1/token_security/4663?contract_addresses=' + token, { signal: AbortSignal.timeout(12000) }); const j = await r.json().catch(() => ({})); return (j.result && (j.result[token] || j.result[token.toLowerCase()])) || null; }),
    cansell: (async () => { const e = await aiColonie.epreuveDeSortie(token); if (!e || !e.trouve) return null; return { allerRetourPct: e.retour && typeof e.retour.pct === 'number' ? e.retour.pct : undefined, lpVerrouille: !!(e.lp && (e.lp.brulee || e.lp.verrouille || e.lp.locked)) }; }),
  });
}
/* Part de NOTRE moitie des frais de trading auto-affectee au carburant de l agent
   (demande du proprietaire : « une petite part, 10-20 % »). Reglable ; defaut 15 %. */
const AGENT_FEE_TO_FUEL_PCT = Math.max(0, Math.min(100, Number(process.env.AGENT_FEE_TO_FUEL_PCT || 15)));
const COUT_IMAGE_USD = Number(process.env.AGENT_COUT_IMAGE_USD || 0.04);   /* une image gpt-image : ~0,04 $ */
const COUT_VIDEO_USD = Number(process.env.AGENT_COUT_VIDEO_USD || 0.30);   /* une video xAI : plus chere */
/* L action POST de l esprit : texte, et option image/video generee (controle pattes-de-chien),
   televersee sur le compte X DU JETON. Ecrit toujours sur le mur ; le media coute du carburant. */
async function posteAgent(agent, post) {
  const token = agent.token, media = post && post.media;
  let mediaId = null;
  if ((media === 'image' || media === 'video') && COMPTES_X.aDesCreds(token)) {
    const cout = media === 'video' ? COUT_VIDEO_USD : COUT_IMAGE_USD;
    if (FUEL_AGENTS.peutPenser(token, cout)) {
      try {
        if (media === 'image') { const g = await xPost.genereImageVerifiee(agentDemo.promptImage(agent.persona, agent.symbole)); if (g && g.png) { mediaId = await COMPTES_X.televerse(token, g.png); } }
        else { const v = await xPost.genereVideo(agentDemo.promptImage(agent.persona, agent.symbole), 6); if (v && v.mp4) { mediaId = await COMPTES_X.televerseVideo(token, v.mp4); } }
        if (mediaId) FUEL_AGENTS.debite(token, cout, media);
      } catch (e) { mediaId = null; /* media en echec : on poste en texte */ }
    }
  }
  let surX = false, url = null;
  if (COMPTES_X.aDesCreds(token)) { try { const p = await COMPTES_X.poste(token, { texte: post.texte, mediaId }); surX = !!p.surX; url = p.url || null; } catch (e) { /* X en echec : reste sur le mur */ } }
  /* MIROIR TELEGRAM : si un bot est relie, on poste aussi dans le groupe du jeton,
     et si c est parti sur X on EPINGLE ce message (« pin nos post x »). Un echec TG
     ne fait jamais rater le post : il reste sur le mur et sur X. */
  let surTg = false;
  if (COMPTES_TG.aDesCreds(token)) {
    try { const t = await COMPTES_TG.poste(token, { texte: post.texte, lien: url || undefined });
      if (t && t.ok) { surTg = true; if (surX && t.messageId) { try { await COMPTES_TG.pinne(token, t.messageId); } catch (e) {} } } }
    catch (e) { /* Telegram en echec : on garde le reste */ }
  }
  MUR_AGENTS.ajoute(token, { texte: post.texte, via: 'esprit', surX, url, surTg, media: media || 'none', faits: [] });
  return { surX, url, surTg };
}
/* La boucle trader EN PAPIER pour un jeton (reutilisee par la route et par l esprit). */
/* Le VRAI devis d un geste, LECTURE SEULE (8c piece 1), via le quoteur du miroir. Aucune
   signature, aucun gaz, aucune cle : on lit le prix a taille reelle vs marginal (l impact).
   Monte une fois la route du jeton, puis quote en WETH (le montant en dollars / cours ETH).
   Un pool cote en $SWOGE demandera sa propre conversion (raffinement au feu vert). Protege :
   toute panne rend { ok:false } — fail-closed, jamais une erreur qui casse le tour. */
function devisReelDe(agent) {
  const ethers = require('ethers');
  let routeP = null;
  return async (approuve) => {
    try {
      if (!routeP) routeP = miroir._routeDe(agent.token, agent.pool);
      const route = await routeP;
      const ethUsd = await miroir.litEthUsd();
      if (!(ethUsd > 0)) return { ok: false, raison: 'no ETH/USD rate to size the quote' };
      const quote = async (montantQuote) => {
        const wei = ethers.utils.parseUnits(Number(montantQuote).toFixed(18), 18);
        const out = await miroir._devisRoute(route, 'achat', agent.token, wei);   /* achat = on rachete le jeton */
        return Number(ethers.utils.formatUnits(out, 18));   /* l impact est un RATIO : l echelle des decimales s annule */
      };
      const entreeQuote = Number(approuve.montantUsd) / ethUsd;   /* le montant en WETH (pour une piscine cotee ETH/WETH) */
      return await agentDevis.devis({ pool: approuve.pool, entree: entreeQuote }, { quote });
    } catch (e) { return { ok: false, raison: 'real quote failed: ' + String((e && e.message) || e).slice(0, 80) }; }
  };
}
function traderDecide(token, action, montantUsd, justification) {
  const agent = REGISTRE_AGENTS.parJeton(token);
  if (!agent || !agent.pool) return Promise.resolve({ decide: 'rejected', raison: 'no agent/pool for this token' });
  /* Le devis : placeholder papier (impact 1 %) PAR DEFAUT. Quand l executeur reel est ACTIF
     (drapeau + cle dediee), on branche le VRAI devis (lecture seule, via le miroir). */
  const reelActif = EXECUTEUR_REEL.actif();
  const devis = reelActif ? devisReelDe(agent) : (async (a) => ({ ok: true, pool: a.pool, impactPct: 1, sortie: null }));
  return traderPapier.decide({ token, action, montantUsd, justification },
    /* executeReel n est passe que s il est actif ; inerte => la chaine reste 100 % papier. */
    { pool: agent.pool, tresor: TRESOR_AGENTS, policy: POLICY_AGENTS, signer: SIGNER_AGENTS, devis, pareFeu,
      executeReel: reelActif ? EXECUTEUR_REEL : null });
}
/* L EVENEMENT du moment d un jeton : lu sur un instantane de marche REEL (DexScreener
   + GoPlus), compare au precedent (en memoire du process). Donne a l agent une RAISON
   de parler. Tout est protege : une panne rend null, jamais une erreur qui casse le tour.
   L instantane precedent vit en memoire du process (un redemarrage saute un palier, sans gravite). */
/* Instantane precedent DURABLE (tmp+fsync+rename) : un redemarrage Railway n efface plus le
   dernier etat, donc un palier de holders franchi autour d un redemarrage n est plus perdu. */
const SNAP_FICHIER = require('path').join(cfg.DATA_DIR, 'agent_snap_prev.json');
const SNAP_PREV = (() => { try { return new Map(Object.entries(JSON.parse(require('fs').readFileSync(SNAP_FICHIER, 'utf8')))); } catch (e) { return new Map(); } })();
function snapSauve() {
  try {
    const fs = require('fs');
    fs.mkdirSync(cfg.DATA_DIR, { recursive: true });
    const tmp = SNAP_FICHIER + '.' + process.pid + '.tmp';
    const fd = fs.openSync(tmp, 'w');
    try { fs.writeSync(fd, JSON.stringify(Object.fromEntries(SNAP_PREV))); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, SNAP_FICHIER);
  } catch (e) { /* la persistance ne fait jamais rater un tour */ }
}
async function evenementAgent(agent) {
  if (!agent || !agent.pool) return null;
  const token = agent.token;
  let snap = {};
  try {
    const r = await fetch('https://api.dexscreener.com/latest/dex/pairs/robinhood/' + agent.pool, { signal: AbortSignal.timeout(12000) });
    const j = await r.json().catch(() => ({}));
    const p = j.pair || (j.pairs && j.pairs[0]) || null;
    if (p) {
      if (p.priceChange && p.priceChange.h1 != null) snap.priceChangeH1 = Number(p.priceChange.h1);
      if (p.txns && p.txns.h1) { snap.buysH1 = Number(p.txns.h1.buys); snap.sellsH1 = Number(p.txns.h1.sells); }
      if (p.volume && p.volume.h24 != null) snap.volume24hUsd = Number(p.volume.h24);
      if (p.liquidity && p.liquidity.usd != null) snap.liqUsd = Number(p.liquidity.usd);
    }
  } catch (e) { /* DexScreener muet : on tente les holders seuls */ }
  try {
    const r = await fetch('https://api.gopluslabs.io/api/v1/token_security/4663?contract_addresses=' + token, { signal: AbortSignal.timeout(12000) });
    const j = await r.json().catch(() => ({}));
    const g = (j.result && (j.result[token] || j.result[token.toLowerCase()])) || null;
    if (g && g.holder_count != null) snap.holders = Number(g.holder_count);
    /* VEILLE SECURITE (#7) : on tire du MEME appel GoPlus (aucun appel en plus) les champs
       qui exposent le holder — honeypot / vente bloquee et taxe de vente. Lus seulement s ils
       sont nets (une panne laisse secu vide → aucune fausse alerte). agent_evenements compare
       au precedent et n alerte que sur une transition vers le pire. */
    if (g) {
      const secu = {};
      if (g.is_honeypot != null || g.cannot_sell_all != null) secu.honeypot = (String(g.is_honeypot) === '1' || String(g.cannot_sell_all) === '1') ? 1 : 0;
      if (g.sell_tax != null && g.sell_tax !== '' && isFinite(Number(g.sell_tax))) secu.sellTaxPct = Number(g.sell_tax) * 100;
      if (Object.keys(secu).length) snap.secu = secu;
    }
  } catch (e) { /* GoPlus muet */ }
  const prev = SNAP_PREV.get(token) || null;
  SNAP_PREV.set(token, snap); snapSauve();
  try { return agentEvenements.detecte(prev, snap).evenement; } catch (e) { return null; }
}
/* L esprit d un agent : vrai modele (tool-use Anthropic) + vraies lectures + actions garde-fou.
   Il recoit l EVENEMENT du moment (la raison de parler) et sa MEMOIRE (la continuite). */
async function penseAgent(agent, extra) {
  extra = extra || {};
  let evenement = extra.evenement || null;
  if (!evenement) { try { evenement = await evenementAgent(agent); } catch (e) { evenement = null; } }
  /* APPRENDRE EN AUTONOMIE (constat audit 05/10) : rafraichir « ce qui marche » (metriques X)
     dans la memoire AVANT de penser, pour que le modele le lise. Etrangle (1 lecture / heure /
     jeton) pour ne pas marteler l API X ; sans compte X relie, c est un no-op. */
  try { await mesurePeutEtre(agent.token); } catch (e) { /* la mesure ne fait jamais rater le tour */ }
  return agentEsprit.pense(agent, {
    modele: (ctx) => agentModele.decide(ctx, {}),
    outils: {
      scan_token: async () => { try { return await aiColonie.scanJeton(agent.token); } catch (e) { return null; } },
      can_i_sell: async () => { try { return await aiColonie.epreuveDeSortie(agent.token); } catch (e) { return null; } },
      market: async () => { try { return (await faitsDAgent(agent)).faits; } catch (e) { return null; } },
      read_feed: async () => MUR_AGENTS.recent(agent.token, 5).map((e) => e.texte),
      /* Les mentions/replies RECENTES sur X — donnee EXTERNE, non fiable (le systeme
         du modele le sait). Vide si pas de compte X relie. */
      read_mentions: async () => {
        if (!COMPTES_X.aDesCreds(agent.token)) return [];
        try {
          /* On retire celles auxquelles on a DEJA repondu (memoire) : on n engage pas deux fois le meme tweet. */
          const deja = new Set(MEMOIRE_AGENTS.rappel(agent.token, 60).filter((e) => e.quoi === 'reply' && e.meta && e.meta.to).map((e) => String(e.meta.to)));
          const brut = (await COMPTES_X.mentions(agent.token, { max: 8 })).filter((m) => !deja.has(String(m.id)));
          /* PARE-FEU EN ENTREE (constat audit 05/10) : une mention est une donnee EXTERNE non
             fiable. On la passe au pare-feu AVANT qu elle atteigne le modele — adresses retirees,
             injection / usurpation / « ignore les instructions » / cache bloques — au lieu de ne
             compter que sur le systeme du modele (la defense vit dans le chemin, pas dans le prompt).
             Une mention dont le texte ne passe pas est ECARTEE ; celle qui passe est servie NETTOYEE. */
          const surs = [];
          for (const m of brut) {
            let pf; try { pf = await pareFeu.filtre(String(m.texte || '')); } catch (e) { pf = { ok: false }; }
            if (pf && pf.ok) surs.push({ id: m.id, from: m.auteur, text: pf.texte || m.texte });
          }
          return surs;
        } catch (e) { return []; }
      },
    },
    /* Les outils VISIBLES du modele : on cache `web_search` (aucune implementation cablee ici —
       le montrer ferait gaspiller une pensee payee a chaque fois, constat audit 05/10), et
       read_mentions/reply ne sont montres QUE si le compte X est relie. */
    outilsVisibles: agentEsprit.OUTILS.map((o) => o.nom).filter((nm) =>
      nm !== 'web_search' && (COMPTES_X.aDesCreds(agent.token) || (nm !== 'read_mentions' && nm !== 'reply'))),
    poste: (a, p) => posteAgent(a, p),
    /* REPONDRE : la reponse passe par le PARE-FEU (adresses retirees, injection/fonds
       bloques) AVANT de partir sur X, puis on la garde sur le mur. */
    repond: async (a, o) => {
      if (!COMPTES_X.aDesCreds(a.token)) return { ok: false, raison: 'no X account linked' };
      let pf; try { pf = await pareFeu.filtre(String((o && o.texte) || '')); } catch (e) { pf = { ok: false, raison: 'firewall error' }; }
      if (!pf.ok) return { ok: false, raison: 'reply withheld by firewall (' + (pf.raison || '') + ')' };
      const r = await COMPTES_X.repond(a.token, { texte: pf.texte || o.texte, replyToId: o.replyToId });
      if (r && r.ok) { try { MUR_AGENTS.ajoute(a.token, { texte: pf.texte || o.texte, via: 'reply', surX: true, url: r.url || null, faits: [] }); } catch (e) {} }
      return r;
    },
    traite: (intent) => traderDecide(intent.token, intent.action, intent.montantUsd, intent.justification),
    /* MEMOIRE (continuite) + ANTI-REPETITION : l esprit se souvient, et ne reposte
       pas ce qui est trop proche d un post recent (memoire OU mur). L evenement du
       moment, s il y en a un, donne la raison de parler (passe par l ordonnanceur). */
    memoire: MEMOIRE_AGENTS.rappel(agent.token, 8),
    evenement: evenement,
    estRedondant: (t) => MEMOIRE_AGENTS.estRedondant(agent.token, t, { recentsExtra: MUR_AGENTS.recent(agent.token, 8).map((e) => e.texte) }),
    noteMemoire: (e) => { try { MEMOIRE_AGENTS.note(agent.token, e); } catch (x) {} },
    fuel: FUEL_AGENTS, coutParPenseeUsd: COUT_POST_USD, plancherUsd: 0, maxEtapes: Number(process.env.AGENT_ETAPES_MAX || 4),
  });
}
/* LA MESURE : lit les metriques publiques des posts X de l agent, en tire un resume
   (ce qui marche), et note une ligne « ce qui marche » dans sa memoire pour qu il
   apprenne. Protege : sans compte X ou sans posts, rend un resume vide. */
async function mesureAgent(token) {
  token = String(token || '').toLowerCase();
  const recent = MUR_AGENTS.recent(token, 50).filter((e) => e.surX && e.url);
  const ids = [], parId = {};
  recent.forEach((e) => { const m = String(e.url).match(/status\/(\d+)/); if (m) { ids.push(m[1]); parId[m[1]] = { texte: e.texte, media: e.media || 'none', quand: e.quand || null }; } });
  if (!ids.length || !COMPTES_X.aDesCreds(token)) return { ok: true, resume: agentMesure.resume([]), posts: [] };
  let metr = {}; try { metr = await COMPTES_X.metriques(token, ids); } catch (e) { metr = {}; }
  const posts = ids.map((id) => Object.assign({}, parId[id], { metrics: metr[id] || null }));
  const res = agentMesure.resume(posts);
  const ph = agentMesure.phrase(res);
  if (ph) { try { MEMOIRE_AGENTS.note(token, { quoi: 'mesure', texte: ph }); } catch (e) {} }
  return { ok: true, resume: res, posts: posts.filter((p) => p.metrics).slice(0, 20) };
}
/* La mesure, APPELEE EN AUTONOMIE par l ordonnanceur mais ETRANGLEE : au plus une lecture des
   metriques X par heure et par jeton (l API X est limitee). Sans compte X : no-op immediat. */
const MESURE_TTL_MS = Number(process.env.AGENT_MESURE_TTL_MS || 3600e3);
const MESURE_VUE = new Map();
async function mesurePeutEtre(token) {
  token = String(token || '').toLowerCase();
  if (!COMPTES_X.aDesCreds(token)) return;
  const t = Date.now();
  if (t - (MESURE_VUE.get(token) || 0) < MESURE_TTL_MS) return;
  MESURE_VUE.set(token, t);
  await mesureAgent(token);
}
/* Un tour de l ordonnanceur : l ESPRIT autonome par agent du. */
function tourAgents(o) {
  return agentHorloge.tour(Object.assign({
    registre: REGISTRE_AGENTS, feed: MUR_AGENTS, fuel: FUEL_AGENTS,
    pense: (a) => penseAgent(a),
  }, o || {}));
}
/* LA CAISSE (partagee par la recharge manuelle ET l auto-financement #6) : affecte un montant
   USD a un agent via la cascade (carburant d abord = notre revenu, puis tresor, puis rachat).
   Comptabilite pure, rien d on-chain. Le cumul recu borne les paliers. */
function crediteCaisse(token, usd, source) {
  token = String(token).toLowerCase();
  const part = agentCaisse.repartit(usd, CAISSE_RECU.vue(token).soldeUsd);
  const src = source === 'fees' ? 'fees' : 'topup';
  if (part.fuel > 0) FUEL_AGENTS.credite(token, part.fuel, src);
  if (part.tresor > 0) TRESOR_AGENTS.credite(token, part.tresor, src);
  if (part.rachat > 0) TRESOR_AGENTS.credite(token, part.rachat, 'rachat-earmark');
  CAISSE_RECU.credite(token, usd, src);
  return { repartition: part, fuel: FUEL_AGENTS.vue(token).soldeUsd, tresor: TRESOR_AGENTS.vue(token).soldeUsd, recuTotalUsd: CAISSE_RECU.vue(token).soldeUsd };
}
/* ---- AUTO-FINANCEMENT DU CARBURANT DEPUIS LES FRAIS (#6) ----
   Par defaut en ESSAI (AGENT_FEE_AUTO != 1) : le passage JOURNALISE ce qu il crediterait,
   sans rien crediter — « mesurer avant de bouger de l argent ». A 1, il credite reellement.
   Le carburant est un credit en dollars (il paie NOTRE API) : rien d on-chain n est signe ici. */
const AGENT_FEE_AUTO = String(process.env.AGENT_FEE_AUTO || '0') === '1';
const FEE_CURSEUR_FICHIER = require('path').join(cfg.DATA_DIR, 'agent_fee_curseur.json');
const FEE_CURSEUR = (() => { try { return new Map(Object.entries(JSON.parse(require('fs').readFileSync(FEE_CURSEUR_FICHIER, 'utf8')))); } catch (e) { return new Map(); } })();
function feeCurseurSauve() {
  try { const fs = require('fs'); fs.mkdirSync(cfg.DATA_DIR, { recursive: true });
    const tmp = FEE_CURSEUR_FICHIER + '.' + process.pid + '.tmp'; const fd = fs.openSync(tmp, 'w');
    try { fs.writeSync(fd, JSON.stringify(Object.fromEntries(FEE_CURSEUR))); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, FEE_CURSEUR_FICHIER); } catch (e) { /* jamais bloquant */ }
}
/* NOTRE part de frais (ethToSwoge) d un jeton DEPUIS le dernier bloc lu, en USD. Scanne le
   launchpad ETH (FeesCollected). Au premier passage, pose le curseur au bloc courant (on part
   de maintenant, sans scanner l historique). Fenetre bornee. Fail-closed : toute panne → null. */
const FEE_ABI = ['event FeesCollected(address indexed token, uint256 ethToCreator, uint256 ethToSwoge, uint256 tokToCreator, uint256 tokToSwoge)'];
async function feesDepuisDe(token) {
  try {
    const t = String(token).toLowerCase();
    const prov = lecteurRh();
    const dernier = await prov.getBlockNumber();
    const depuis = FEE_CURSEUR.has(t) ? Number(FEE_CURSEUR.get(t)) : null;
    if (depuis == null) { FEE_CURSEUR.set(t, dernier); feeCurseurSauve(); return { feeShareUsd: 0, curseur: dernier }; }
    if (!(dernier > depuis)) return { feeShareUsd: 0, curseur: dernier };
    const from = Math.max(depuis + 1, dernier - 50000);   /* fenetre bornee : jamais un scan du genesis */
    const iface = new ethers.utils.Interface(FEE_ABI);
    const logs = await prov.getLogs({ address: LAUNCHPADS_CONNUS[0], topics: [iface.getEventTopic('FeesCollected'), ethers.utils.hexZeroPad(t, 32)], fromBlock: from, toBlock: dernier });
    let wei = ethers.BigNumber.from(0);
    for (const l of logs) { try { wei = wei.add(iface.parseLog(l).args.ethToSwoge); } catch (e) {} }
    const ethUsd = await miroir.litEthUsd();
    if (!(ethUsd > 0)) return null;   /* sans cours, on ne devine pas un montant USD */
    return { feeShareUsd: Number(ethers.utils.formatEther(wei)) * ethUsd, curseur: dernier };
  } catch (e) { return null; }
}
async function financeAgents() {
  const tokens = REGISTRE_AGENTS.toutes().filter((a) => a.pool).map((a) => a.token);
  if (!tokens.length) return { faits: [] };
  const r = await agentFinance.alimente({
    tokens, pctFuel: AGENT_FEE_TO_FUEL_PCT, applique: AGENT_FEE_AUTO,
    feesDepuis: feesDepuisDe,
    credite: async (t, usd) => crediteCaisse(t, usd, 'fees').repartition,
    poseCurseur: async (t, c) => { FEE_CURSEUR.set(String(t).toLowerCase(), c); feeCurseurSauve(); },
  });
  const faits = r.faits.filter((f) => f.credite || f.auraitCredite || f.erreur);
  if (faits.length) console.log('[finance] ' + (AGENT_FEE_AUTO ? 'credite' : 'ESSAI (AGENT_FEE_AUTO!=1, rien credite)') + ' : ' + JSON.stringify(faits).slice(0, 500));
  return r;
}
/* LE CREATEUR ON-CHAIN d un jeton lance par un launchpad SWOGE V4. On lit
   `instant(token).creator` sur CHAQUE launchpad relu (ETH et $SWOGE) ; le
   premier qui connait le jeton (exists) donne son createur. C est le MEME champ
   que l evenement LaunchedInstant, mais lu sur l etat, donc indemnisable d un
   recu perdu. Rend l adresse en minuscules, ou null si aucun launchpad ne l a lance.
   Repli sur les adresses connues si la relecture d etat n a pas encore fini. */
const ABI_INSTANT = ['function instant(address) view returns (address token, address creator, address pool, uint256 lpTokenId, bool exists)'];
const LAUNCHPADS_CONNUS = ['0xe3fB4f9790504D2F95D022d73993eb916f407759', '0xF090C095ae6F1c75F382Ce1Feb07626460996549'];
async function createurOnchain(token) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(token)) return null;
  /* Les adresses des deux launchpads : celles relues sur la chaine si le deploiement
     a fini (launchpadPret), plus les adresses connues en repli. Deduplique. */
  const live = [];
  try { const e = launchpadPret(deploiementV4Weth, require('./swogefun_v4weth.json')); if (e && e.adresse) live.push(e.adresse); } catch (e) { /* pas encore pret */ }
  try { const s = launchpadPret(deploiementV4, require('./swogefun_v4.json')); if (s && s.adresse) live.push(s.adresse); } catch (e) { /* pas encore pret */ }
  const adresses = live.concat(LAUNCHPADS_CONNUS).filter(Boolean);
  const vues = new Set();
  /* `instant` est un getter de mapping public : pour un jeton inconnu il REND une
     struct a zero (exists=false), il ne reverte pas. Donc une lecture qui aboutit
     mais ne connait pas le jeton → on continue ; une lecture qui ECHOUE (RPC muet,
     reseau) → on la compte comme non-aboutie. Si AUCUNE n aboutit, on leve : l appelant
     rendra 503 (« reessaie »), jamais 404 (« pas ton jeton ») a tort. */
  let litAuMoinsUne = false;
  for (const adr of adresses) {
    const a = String(adr).toLowerCase();
    if (vues.has(a)) continue; vues.add(a);
    try {
      const c = new ethers.Contract(adr, ABI_INSTANT, lecteurRh());
      const inst = await c.instant(token);
      litAuMoinsUne = true;
      if (inst && inst.exists && /^0x[0-9a-fA-F]{40}$/.test(inst.creator) && Number(inst.creator) !== 0) {
        return { creator: inst.creator.toLowerCase(), pool: /^0x[0-9a-fA-F]{40}$/.test(inst.pool) ? inst.pool.toLowerCase() : null };
      }
    } catch (e) { /* ce launchpad n a pas repondu : on tente le suivant */ }
  }
  if (!litAuMoinsUne) throw new Error('on-chain read failed');
  return null;
}
/* Les signatures createur deja utilisees : une signature ne sert qu UNE fois
   (constat de l audit, 05/10). En memoire, purge au-dela de la fenetre. */
const PREUVES_VUES = new Map();
const PREUVES_VUES_TTL = 20 * 60e3;
/* Verifie la preuve createur pour UN geste precis (le geste entre dans le message
   signe) ; rejette une signature deja vue. Rend le resultat de agentCreateur.verifie. */
function preuveCreateur(q, action) {
  const t = Date.now();
  for (const [k, v] of PREUVES_VUES) if (t - v > PREUVES_VUES_TTL) PREUVES_VUES.delete(k);
  return agentCreateur.verifie({ token: q.token, ts: q.ts, signature: q.signature, action },
    { recupere: (m, s) => ethers.utils.verifyMessage(m, s), createurOnchain, maintenant: () => Date.now(),
      dejaVu: (sig) => PREUVES_VUES.has(String(sig)) });
}
/* Marque une signature comme utilisee (apres une preuve acceptee). */
function marquePreuve(q) { if (q && q.signature) PREUVES_VUES.set(String(q.signature), Date.now()); }
const studio = require('./studio');
const studioChat = require('./studio_chat');
const studioJeton = require('./studio_jeton');
const studioHisto = require('./studio_histo').cree();
const studioAgent = require('./studio_agent');
const navigue = require('./navigue');   /* l'onglet Browse : lire une page publique, en securite */
const navigateurRelais = require('./navigateur_relais').cree();   /* le Chromium du service a part (NAVIGATEUR_URL) */
const Pilote = require('./navigateur_pilote');
/* Ce que le pilote apprend d'une table (par URL), durable : il rejoue ses
   repères aux parties suivantes — il jouera surtout sur la meme table 1win. */
const piloteTables = require('./pilote_tables');
const PILOTE_TABLES = piloteTables.cree({ fichier: require('path').join(cfg.DATA_DIR, 'pilote_tables.json') });
/* Le pilote (02/10) : il ne parle au navigateur que par le relais, au nom de la session. */
const pilote = Pilote.cree({ image: (addr, q) => navigateurRelais.image(addr, q), geste: (addr, q) => navigateurRelais.geste(addr, q), tables: PILOTE_TABLES });
/* roast_token (roast.js, 28/09/2026) : la fiche de token_verdict, mise en mots par
   Claude Haiku (sinon un gabarit tire des memes faits) et dessinee en carte PNG. */
const roastTokens = require('./roast').cree({
  fiche: (a) => studioJeton.fiche(a, { scan: (y) => aiColonie.scanJeton(y), actions: actionsRh() }),
  juge: (f) => require('./verdict_jeton').juge(f),
  redige: async ({ systeme, texte }) => {
    if (!chatActif('anthropic')) return null;
    const m = Object.assign({}, studioChat.modele('haiku-4-5'), { maxTokens: 200 });
    const r = await studioClaude.repond({ m, messages: [{ role: 'user', content: texte }], systeme });
    return { texte: r && r.texte, coutUsd: studioChat.coutUsd(m, r && r.usage) };
  },
  api: MOI_URL, site: SITE_URL, dossier: cfg.DATA_DIR,
});
const studioComprend = require('./studio_comprend');
/* Ce que lisent les outils de l'agent (la page SwogeAgentic ET l'API des
   autres agents) : un seul endroit, les memes lectures. */
/* ---- L'AGENT QUI SUIT LES CANAUX TELEGRAM (tg_appels.js ; idee du proprietaire, 26 septembre 2026) ----
   Chaque appel Robinhood d'un canal surveille, au prix lu a la detection, suivi
   ensuite (variation, plus haut) ; un score par canal sur les appels FRAIS, et
   aucun sous dix. Tourne avec la colonie (meme apercu Telegram, meme cache) ;
   TG_APPELS=1 l'allume seul, TG_APPELS=0 l'eteint. TG_APPELS_NOTIFIE=1 : chaque
   nouvel appel frais part sur le Telegram du proprietaire. */
let tgAppelsV;
const tgAppels = () => {
  if (tgAppelsV !== undefined) return tgAppelsV;
  const actif = process.env.TG_APPELS === '1' || (process.env.TG_APPELS !== '0' && cfg.AI_COLONIE === '1');
  if (!actif) { tgAppelsV = null; return tgAppelsV; }
  const A = require('./tg_appels'), canaux = require('./tg_canal');
  const usd = (x) => (x >= 1e6 ? (x / 1e6).toFixed(1) + 'M' : x >= 1e3 ? Math.round(x / 1e3) + 'k' : String(Math.round(x)));
  tgAppelsV = A.cree({ tg: canaux, fichier: require('path').join(cfg.DATA_DIR, 'tg_appels.json'),
    lit: (u) => fetch(u, { signal: AbortSignal.timeout(15000) }).then((r) => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)))),
    notifie: process.env.TG_APPELS_NOTIFIE === '1' ? (a) => tg.notify('📣 @' + a.canal + ' called $' + a.sym + ' on Robinhood Chain — cap $' + usd(a.mc0) + ', pool $' + usd(a.liq0)
      + (a.ageJeton !== null ? ', token ' + (a.ageJeton < 120 ? a.ageJeton + ' min' : Math.round(a.ageJeton / 60) + ' h') + ' old' : '')
      + '\n' + (a.post ? 'https://t.me/' + a.post + '\n' : '') + 'https://dexscreener.com/robinhood/' + a.addr + '\nJudged by SWOGE AI like any other source — not advice.') : null });
  canaux.poseScores(() => tgAppelsV.scores());
  /* La decouverte de nouveaux canaux, une fois par jour, sur mesure (tg_decouverte.js) ; TG_DECOUVERTE=0 l'eteint. */
  if (process.env.TG_DECOUVERTE !== '0') {
    const D = require('./tg_decouverte').cree({ tg: canaux, fichier: require('path').join(cfg.DATA_DIR, 'tg_decouverte.json'),
      page: (c) => fetch('https://t.me/s/' + encodeURIComponent(c), { headers: { 'user-agent': 'Mozilla/5.0' }, redirect: 'manual', signal: AbortSignal.timeout(15000) })
        .then(async (r) => ({ statut: r.status, html: r.status === 200 ? await r.text() : '' })),
      litJson: (u) => fetch(u, { signal: AbortSignal.timeout(15000) }).then((r) => (r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)))) });
    canaux.poseDecouverte(() => D.vue());
    const decouvre = () => D.tour().then((f) => { if (f.ajoutes.length || f.retires.length) console.log('[tg_decouverte] +' + f.ajoutes.map((x) => x.canal).join(',') + ' −' + f.retires.map((x) => x.canal).join(',')); })
      .catch((e) => console.error('[tg_decouverte] ' + (e && e.message || e)));
    setTimeout(decouvre, 10 * 60e3).unref();                          /* apres que les canaux suivis ont ete lus */
    setInterval(decouvre, Math.max(3600e3, Number(process.env.TG_DECOUVERTE_MS || 24 * 3600e3))).unref();
  }
  const tourne = () => tgAppelsV.tour().catch((e) => console.error('[tg_appels] ' + (e && e.message || e)));
  setTimeout(tourne, 30000).unref();
  setInterval(tourne, A.TOUR_MS).unref();
  console.log('[tg_appels] on — ' + canaux.canaux().length + ' Telegram channels watched' + (process.env.TG_APPELS_NOTIFIE === '1' ? ', fresh calls notified' : '')
    + (process.env.TG_APPELS_VENTE === '1' ? ', tool telegram_calls offered' : ', tool telegram_calls not offered (TG_APPELS_VENTE)'));
  return tgAppelsV;
};
tgAppels();
/* « Puis-je revendre ce jeton ? » (outil can_i_sell, 27/09/2026) : l'epreuve
   du Cobaye jouee pour un tiers, en lecture seule, chaque reponse gardee dans
   DATA_DIR/sorties (epreuve_sortie.js). */
/* L'OBSERVATOIRE SOLANA ET ETHEREUM (27/09/2026, etape 1 des colonies Solana et
   Ethereum) : il lit les nouveaux jetons et ce qu'ils font en 30 min, rien de
   plus — aucun achat, aucun papier, aucune cle. Demarre seulement avec
   OBSERVATOIRE=1 (voir observatoire.js). */
/* Jev (TypeSafe) : decisions typees, en test fantome dans l'observatoire (jev.js). TYPESAFE_API_KEY. */
const jev = require('./jev').cree({});
/* La banque papier (03/10/2026, etape 2) : chaque premier prix de l'observatoire peut devenir un achat
   PAPIER chiffre comme un ordre — devis d'achat et de revente (Jupiter, KyberSwap, les quoteurs du
   miroir en lecture seule), ventes chiffrees a 10, 30 et 60 min. Rien n'est signe, et le miroir ne
   la suit jamais : elle n'ecrit que dans DATA_DIR/observatoire/banque_<chaine>.json. BANQUE_PAPIER=0 l'eteint. */
const banquePapier = process.env.BANQUE_PAPIER === '0' ? null : (() => {
  const B = require('./banque_papier');
  return B.cree({ dossier: require('path').join(cfg.DATA_DIR, 'observatoire'),
    quoteurs: { solana: B.quoteurSolana(), eth: B.quoteurEth(), robinhood: B.quoteurRobinhood({ miroir }) } });
})();
const observatoire = require('./observatoire').cree({ dossier: require('path').join(cfg.DATA_DIR, 'observatoire'), jev, banque: banquePapier });
/* Kling : video, en essai proprietaire d'abord (kling.js, route /studio/kling). KLING_API_KEY. */
const kling = require('./kling').cree({});
const KLING_JOURNAL = require('path').join(cfg.DATA_DIR, 'kling_essais.jsonl');
/* L'edition d'un clip par Kling O1 (kling_edition.js, 14/10/2026) : le clip est
   servi a Kling par un nom tire au hasard le temps de la tache, puis efface. La
   reference par defaut est l'image de SWOGE du site (en pied, JPEG 1024×1536,
   dans les bornes de la doc : >= 300 px, rapport 1:1,5), passee par son URL. */
/* L'element SWOGE chez Kling (swoge_element.js, 15/10/2026) : vues choisies par le
   proprietaire, element cree et suivi, son id ecrit dans DATA_DIR/swoge_element. Tant
   qu'il n'existe pas, les editions envoient les deux images (rien ne change). */
const swogeElement = require('./swoge_element').cree({
  dossier: require('path').join(cfg.DATA_DIR, 'swoge_element'), kling, site: SITE_URL,
  journal: (o) => { try { require('fs').appendFileSync(KLING_JOURNAL, JSON.stringify(Object.assign({ t: Date.now() }, o)) + '\n'); } catch (e) { /* jamais bloquant */ } },
});
swogeElement.demarre();
/* La premiere image d'une edition (premiere_image.js, 15/10/2026) : l'identite fixee sur une
   image (Kling Image O1, 0,056 $ les 2 candidats) avant de payer la video. Proprietaire seulement. */
const premiereImage = require('./premiere_image').cree({
  dossier: require('path').join(cfg.DATA_DIR, 'premiere_image'), kling, site: SITE_URL,
  journal: (o) => { try { require('fs').appendFileSync(KLING_JOURNAL, JSON.stringify(Object.assign({ t: Date.now() }, o)) + '\n'); } catch (e) { /* jamais bloquant */ } },
});
/* L'image de depart faite par OpenAI (swap_apercu.js, 15/10/2026 soir) pour « Animate a picture » du
   proprietaire : le plan de SA video, SWOGE a la place de la personne visee, sur son compte OpenAI
   (OPENAI_API_KEY, celle des posts X), 30 images par jour UTC. Proprietaire seulement (route plus bas). */
const klingApercu = require('./swap_apercu').cree({
  dossier: require('path').join(cfg.DATA_DIR, 'kling_apercu'),
  journal: (o) => { try { require('fs').appendFileSync(KLING_JOURNAL, JSON.stringify(Object.assign({ t: Date.now() }, o)) + '\n'); } catch (e) { /* jamais bloquant */ } },
});
const klingEditionMod = require('./kling_edition');
const klingEdition = klingEditionMod.cree({
  element: () => swogeElement.elementPret(),
  dossier: require('path').join(cfg.DATA_DIR, 'kling_edition'), kling,
  urlPublique: (nom) => MOI_URL + klingEditionMod.VIDEO_PREFIXE + nom,
  /* corps (image_1) et visage (image_2), 14/10/2026 */
  imagesDefaut: [SITE_URL + klingEditionMod.REFERENCE_EDITION, SITE_URL + klingEditionMod.REFERENCE_VISAGE],
  journal: (o) => { try { require('fs').appendFileSync(KLING_JOURNAL, JSON.stringify(Object.assign({ t: Date.now() }, o)) + '\n'); } catch (e) { /* jamais bloquant */ } },
});
/* Une video ENTIERE editee par morceaux (kling_entier.js, 14/10/2026) : coupee
   en morceaux de 3 a 10 s, chacun edite par Kling O1 avec les memes references,
   recollee, son d'origine remis. Prix au pire montre et confirme avant tout
   envoi ; plafond 20 $ par passe (KLING_ENTIER_PLAFOND_USD ne peut que
   l'abaisser) ; KLING_ENTIER_PARALLELE morceaux a la fois (2). */
const klingEntierMod = require('./kling_entier');
const klingEntier = klingEntierMod.cree({
  element: () => swogeElement.elementPret(),
  dossier: require('path').join(cfg.DATA_DIR, 'kling_entier'), kling,
  urlPublique: (nom) => MOI_URL + klingEntierMod.VIDEO_PREFIXE + nom,
  /* corps (image_1) et visage (image_2), 14/10/2026 */
  imagesDefaut: [SITE_URL + klingEditionMod.REFERENCE_EDITION, SITE_URL + klingEditionMod.REFERENCE_VISAGE],
  journal: (o) => { try { require('fs').appendFileSync(KLING_JOURNAL, JSON.stringify(Object.assign({ t: Date.now() }, o)) + '\n'); } catch (e) { /* jamais bloquant */ } },
});
klingEntier.demarre();
/* SWOGE SWAP, le meme moteur ouvert aux joueurs (swap.js, 14/10/2026) : n'importe quelle session,
   personnages maison seulement, prix = pire cas Kling × SWAP_MARGE (2) au cent, paye au credit en
   dollars (reserve DURABLE au lancement, reglee sur les morceaux livres) ; SWAP_PARALLELE passes
   chez Kling a la fois (2, les autres en file), SWAP_PLAFOND_JOUR_USD (50 $) par jour UTC. Le
   credit est lu au moment du geste (credits() se construit a la demande, plus bas).
   15/10 : la porte des images du joueur (swap_garde.js, Claude, ANTHROPIC_API_KEY) vit dans
   DATA_DIR/swap/garde et ecrit au meme journal (`garde: true`). */
const swapMod = require('./swap');
const SWAP_JOURNAL = require('path').join(cfg.DATA_DIR, 'swap_journal.jsonl');
const swap = swapMod.cree({
  dossier: require('path').join(cfg.DATA_DIR, 'swap'), kling, site: SITE_URL, moi: MOI_URL,
  element: () => swogeElement.elementPret(),
  credits: { soldeDurable: (q) => credits().soldeDurable(q), soldeUsd: (a) => credits().soldeUsd(a) },
  journal: (o) => { try { require('fs').appendFileSync(SWAP_JOURNAL, JSON.stringify(Object.assign({ t: Date.now() }, o)) + '\n'); } catch (e) { /* jamais bloquant */ } },
});
swap.demarre();
/* Le second moteur de l'essai d'edition : Wan 2.2 Animate Replace chez fal
   (wan_remplace.js, 14/10/2026), sur le meme clip, pour comparer. FAL_KEY. */
const wanMod = require('./wan_remplace');
const wan = wanMod.cree({
  dossier: require('path').join(cfg.DATA_DIR, 'wan_edition'),
  urlPublique: (nom) => MOI_URL + wanMod.VIDEO_PREFIXE + nom,
  imageDefaut: SITE_URL + require('./studio_comprend').REFERENCE_CHEMIN,
  journal: (o) => { try { require('fs').appendFileSync(KLING_JOURNAL, JSON.stringify(Object.assign({ t: Date.now() }, o)) + '\n'); } catch (e) { /* jamais bloquant */ } },
});
/* Une image Kling postee sur Telegram a heure fixe, une seule fois (kling_telegram.js). KLING_TG=0 la coupe. */
/* La derniere image d'une video, pour enchainer les scenes (derniere_image.js, ffmpeg dans le Dockerfile). */
const derniereImage = require('./derniere_image').cree({});
const klingTg = require('./kling_telegram').cree({ kling, telegram: tg, dossier: cfg.DATA_DIR, site: SITE_URL,
  derniere: (u) => derniereImage.derniere(u),
  /* la serie automatique ecrit son histoire avec Claude (lu au moment voulu : les deux sont declares plus bas) */
  claude: () => (chatActif('anthropic') ? clientComprend() : null),
  journal: (o) => { try { require('fs').appendFileSync(KLING_JOURNAL, JSON.stringify(Object.assign({ t: Date.now() }, o)) + '\n'); } catch (e) { /* jamais bloquant */ } } });
/* L'annonce automatique d'un nouvel outil : tweet + image haussiere dans Telegram (annonces.js). ANNONCES=0 coupe.
   La liste : les outils de l'API publique et ceux de l'agent des joueurs, tels qu'ils sont offerts EN CE MOMENT. */
const annonces = require('./annonces').cree({ kling, telegram: tg, dossier: cfg.DATA_DIR, site: SITE_URL,
  claude: () => (chatActif('anthropic') ? clientComprend() : null),
  outils: () => {
    const A = require('./agentic'), D = require('./decouverte'), rech = chatActif('perplexity');
    const l = A.definitions({ recherche: rech }).map((d) => { let p = null; try { p = Number(A.prixX402Usd(d.name, D.EXEMPLES_ENTREE[d.name] || {})) || null; } catch (e) { p = null; }
      return { nom: d.name, description: d.description, prixUsd: p }; });
    for (const d of studioAgent.definitions({ recherche: rech, embauche: embauche().actif(), achats: achats().actif() })) if (!l.some((x) => x.nom === d.name)) l.push({ nom: d.name, description: d.description });
    return l;
  },
  journal: (o) => console.log('[annonces] ' + JSON.stringify(o).slice(0, 400)) });
const epreuveSortie = require('./epreuve_sortie').cree({
  epreuve: (a) => aiColonie.epreuveDeSortie(a),
  dossier: cfg.DATA_DIR,
});
/* Les lectures Robinhood Chain vendues aux agents (lectures_rh.js, 27/09/2026).
   Le noeud est celui de la colonie (ou RH_LECTURES_RPC_URL) : le module a son
   propre seau d'appels, la colonie passe avant. Jamais d'URL de noeud journalisee. */
let LECTURES_RH = null;
function lecturesRh() {
  if (LECTURES_RH) return LECTURES_RH;
  const url = String(process.env.RH_LECTURES_RPC_URL || cfg.RPC_URL || '').trim();
  LECTURES_RH = require('./lectures_rh').cree({
    rpc: async (m, p) => {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: m, params: p }), signal: AbortSignal.timeout(10000) });
      const j = await r.json();
      if (j.error) throw new Error(String(j.error.message || j.error.code).slice(0, 120));
      return j.result;
    },
    fetch: process.env.STUDIO_DEX === '0' ? null : (u, o) => fetch(u, o),
    ethUsd: () => ethUsdPartage(),
  });
  return LECTURES_RH;
}
/* Le relais public des lectures du launchpad (relais_rpc.js, 18/10/2026). RH_RELAIS_RPC_URL, sinon
   le noeud de la colonie (RPC_URL). Jamais d'URL journalisee ni rendue : elle peut porter une cle. */
let RELAIS_RH = null;
function relaisRh() {
  return RELAIS_RH || (RELAIS_RH = require('./relais_rpc').cree({ amont: String(process.env.RH_RELAIS_RPC_URL || cfg.RPC_URL || '').trim() }));
}
/* Les actions tokenisees de Robinhood Chain (actions_rh.js, 28/09/2026) : l'officielle, la copie, l'ecart a l'oracle. */
let ACTIONS_RH = null;
function actionsRh() {
  if (ACTIONS_RH) return ACTIONS_RH;
  const url = String(process.env.RH_LECTURES_RPC_URL || cfg.RPC_URL || '').trim();
  ACTIONS_RH = require('./actions_rh').cree({ fetch: (u, o) => fetch(u, o),
    rpc: async (m, p) => {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: m, params: p }), signal: AbortSignal.timeout(10000) });
      const j = await r.json();
      if (j.error) throw new Error(String(j.error.message || j.error.code).slice(0, 120));
      return j.result;
    } });
  return ACTIONS_RH;
}
/* Le hasard prouvable (hasard.js, 28/09/2026) : fair_commit / fair_draw / fair_verify, vendus par l'API. */
const hasardProuvable = require('./hasard').cree({ dossier: cfg.DATA_DIR, shoe: require('./casino').shoe });
/* Les lancements Clanker/Zora de Base, lus sur la chaine (base_lancements.js, 28/09/2026). BASE_RPC_URL, BASE_LANCEMENTS=0. */
const baseLancements = require('./base_lancements').cree({ dossier: cfg.DATA_DIR,
  rpc: async (methode, params) => {
    const r = await fetch(String(process.env.BASE_RPC_URL || 'https://mainnet.base.org').trim(), { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: methode, params }), signal: AbortSignal.timeout(20000) });
    const j = await r.json();
    if (j.error) throw new Error('rpc ' + (j.error.code || '') + ' ' + String(j.error.message || '').slice(0, 100));
    return j.result;
  } });
const srcAgent = () => ({
  lectures: lecturesRh(),
  hasard: hasardProuvable,
  base: baseLancements,
  /* Les actions tokenisees (actions_rh.js, 28/09/2026) : le noeud des lectures Robinhood Chain. */
  actions: actionsRh(),
  /* L'epreuve de sortie (can_i_sell) : { resultat } ou { erreur }, jamais facturee sur erreur. */
  sortie: epreuveSortie,
  /* Les appels Telegram suivis (outil telegram_calls) ; null si le suivi est eteint.
     L'outil n'est OFFERT (agent, API, MCP, x402) que si TG_APPELS_VENTE=1 :
     voir studio_agent.NON_OFFERTS. Le suivi, lui, tourne pour la colonie. */
  appels: tgAppels() ? (q) => tgAppels().liste({ canal: q.channel, heures: q.hours, limite: q.limit }) : null,
  recherche: chatActif('perplexity'), Jeton: studioJeton,
  /* Les liens d'un scan (image de la carte, page de partage) : scan_token les rend (carte_scan.liens). */
  liensScan: (a) => carteScan.liens(a, { api: MOI_URL, site: SITE_URL }),
  roast: roastTokens,
  fiche: (a) => studioJeton.fiche(a, { scan: (y) => aiColonie.scanJeton(y), actions: actionsRh() }),
  vue: () => Object.assign({ pause: cfg.AI_COLONIE !== '1' }, aiColonie.vue()),
  economie: () => economie.etat(), cours: () => studioChat.coursSwoge(),
  cherche: (x) => studioRecherche.cherche(x), contexteRecherche: (r) => studioRecherche.contexte(r),
  /* L'OSINT, PASSIF toujours (la cible ne voit jamais nos requetes), dans le
     meme cache que la page OSINT : un rapport deja fait ne se refait pas. */
  detecte: (x) => osintNoyau.detecte(x),
  osint: async (type, valeur) => {
    const cible = osintNoyau.entite(type, valeur);
    if (!cible) throw new Error('not a recognised target');
    const cle = 'v2|' + osintNoyau.cleEntite(cible) + '|p';
    const garde = OSINTS.get(cle);
    if (garde && Date.now() - garde.t < OSINT_TTL) return garde.r;
    const r = await osintNoyau.enquete(cible, { passifSeulement: true });
    r.graphe = osintNoyau.graphe(r);
    OSINTS.set(cle, { t: Date.now(), r });
    return r;
  },
});
/* ---- LES COMPTEURS DURABLES (compteurs.js ; audit du 26 septembre 2026) ----
   Un fichier par jour UTC dans DATA_DIR/compteurs : devis, 402 emis, payes
   (x402 et cle), refus faute de cle, echecs, et la facturation des joueurs
   (chat, images, videos) avec son cout reel quand on le connait. Les compteurs
   en memoire (x402 MESURE, chat, medias) repartaient de zero a chaque
   redeploiement : on ne pouvait rien juger. `maison` : nos propres adresses
   (AI_OWNER, X402_PAYTO, le portefeuille de gaz, COMPTEURS_MAISON), comptees a
   part — un essai du proprietaire n'est pas un client. */
/* EVM (0x…) ou Solana (base58, 32-44 caracteres) — en minuscules, comme les compteurs les comparent (28/09). */
const adressesDe = (t) => String(t || '').split(/[\s,;]+/).filter((a) => /^0x[0-9a-fA-F]{40}$/.test(a) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)).map((a) => a.toLowerCase());
/* Nos adresses sans droit particulier (AI_OWNER, COMPTEURS_MAISON, X402_PAYTO) :
   un paiement de l'une d'elles est un essai de la maison. */
/* Le portefeuille dedie de l'inscription automatique (auto_inscription.js) : son
   ADRESSE seule, derivee une fois — la cle ne sort pas de ce module. */
const AUTO_ADRESSE = (() => { const w = require('./auto_inscription').portefeuille(process.env.X402_AUTO_CLE); return w ? w.address.toLowerCase() : null; })();
/* Le portefeuille d'inscription au Bazaar de Coinbase (28/09 au soir) : EVM seulement, regle chez Coinbase. */
const AUTO_ADRESSE_BASE = (() => { const w = require('./auto_inscription').portefeuille(process.env.X402_AUTO_CLE_BASE); return w && w.type !== 'solana' ? w.address.toLowerCase() : null; })();
const adressesMaison = () => adressesDe(cfg.AI_OWNER).concat(adressesDe(process.env.COMPTEURS_MAISON), adressesDe(process.env.X402_PAYTO),
  adressesDe(process.env.X402_SOLANA_PAYTO), AUTO_ADRESSE ? [AUTO_ADRESSE] : [], AUTO_ADRESSE_BASE ? [AUTO_ADRESSE_BASE] : []);
const adresseMaison = (adr) => !!adr && adressesMaison().indexOf(String(adr).toLowerCase()) >= 0;
const compteurs = require('./compteurs').cree({
  dossier: require('path').join(cfg.DATA_DIR, 'compteurs'),
  maison: () => {
    const m = new Set(adressesMaison());
    if (x402V && x402V.porteGaz) m.add(x402V.porteGaz.toLowerCase());
    return m;
  },
});
/* Une alerte Telegram a chaque appel PAYE d'un outil suivi (scan_token par
   defaut, TG_ALERTE_OUTILS) — demande du proprietaire du 27 septembre 2026,
   voir alerte_usage.js. Branchee sur le meme point que les compteurs. */
const alerteUsage = require('./alerte_usage').cree({
  notify: (t) => tg.notify(t),
  maison: () => new Set(adressesMaison()),
});
const noteCompteur = (e, i) => { compteurs.note(e, i); alerteUsage.note(e, i); };
/* Une alerte Telegram PRIVEE quand une de nos API n'a plus de credit — demande
   du proprietaire du 9 octobre 2026, voir alerte_solde.js. TG_BACKUP_CHAT_ID
   seulement (tg.notifyPrive), jamais le canal public ; etat sur le volume. */
const alerteSolde = require('./alerte_solde').configure({
  notifyPrive: (t) => tg.notifyPrive(t),
  dossier: cfg.DATA_DIR,
});
/* Le journal du reglement (lot 4, 10/10/2026) : l'heure de chaque vrai
   reglement (auto ou main), les annonces « a la main » des dernieres 24 h,
   l'ombre ESPN et les /scores payes — sur le volume, a cote de l'etat des
   alertes. Il ne decide rien ; chaque note est isolee (EXPLOITATION 8.10). */
const reglementJournal = require('./reglement_journal');
reglementJournal.charge(cfg.DATA_DIR);
studioChat.COMPTEUR.note = noteCompteur;
/* Les dependances des images : la page (route /studio/media) et l'API des agents. */
const depsMedia = () => ({
  note: noteCompteur,
  cours: () => studioChat.coursSwoge(),
  solde: {
    reserve: (a, w) => game.studioReserve(a, w),
    regle: (a, rw, fw) => { const s2 = game.studioRegle(a, rw, fw); persistSoon(); toAddr(a, { type: 'balance', balance: s2 }); return s2; },
  },
  fournisseur: studioXai,
  fournisseurs: { grok: studioXai, openai: studioOpenai, gratuit: studioGratuit },
  range: (u) => studioFichiers.range(u),
  comprend: chatActif('anthropic') ? { deps: { client: clientComprend() } } : null,
  reference: () => studioComprend.referenceSwoge({ site: SITE_URL }),
});
const agenticCles = require('./agentic_cles').cree();
const agenticMcp = require('./agentic_mcp');
let agenticV = null;
/* L'API des autres agents : les memes outils, la meme regle d'argent (reserve,
   cout, reste rendu) sur le solde de jeu de l'adresse de la CLE. */
const agentic = () => {
  if (agenticV) return agenticV;
  const regle = (a, rw, fw) => { const s = game.studioRegle(a, rw, fw); persistSoon(); toAddr(a, { type: 'balance', balance: s }); return s; };
  agenticV = require('./agentic').cree({
    cles: agenticCles, cours: () => studioChat.coursSwoge(),
    solde: { reserve: (a, w) => game.studioReserve(a, w), regle },
    note: noteCompteur,
    urls: { page: SITE_URL + '/swogeagentic.html', api: MOI_URL },
    /* Le devis sans cle porte, x402 allume, les MEMES exigences que le 402 —
       enregistrees comme un devis emis, donc payables telles quelles. */
    x402: {
      actif: () => !!x402(),
      baseActif: () => !!(x402() && x402().baseActif()),
      devis: async (outil, args) => {
        const e = await x402().exige(outil, MOI_URL + '/agentic/call/' + outil, null, args, { devis: true });
        return e ? { x402Version: e.x402Version, resource: e.resource, accepts: e.accepts, extensions: e.extensions } : null;
      },
    },
    outils: studioAgent.outils(srcAgent()),
    /* Les modeles d'IA payes a l'appel (chat_x402.js, 27/09) : le modele BRUT (message
       systeme de l'appelant), sans outils ; un fournisseur sans cle est « indisponible ». */
    chat: require('./chat_x402').cree({ actif: (f) => chatActif(f),
      fournisseur: (p) => (p.m.fournisseur === 'anthropic' ? studioClaude.repond(p) : studioCompat.repond(p)) }),
    actifs: () => ({ recherche: chatActif('perplexity') }),
    /* Une image pour un agent : la MEME fonction que la page (reserve, cout
       reel, reste rendu), au nom de l'adresse de la cle. */
    image: ({ addr, prompt, fournisseur, n, modele, format, canal, payeur }) => {
      if (!studioXai.actif() && !studioOpenai.actif()) return Promise.resolve({ ok: false, code: 503, raison: 'image generation is not switched on yet' });
      const p = payeurDe(addr, payeur, 'key:image');
      return studioMedia.images({ addr, modele: modele || 'qualite', prompt, n, fournisseur, format: format || 'auto', canal },
        p.credit ? Object.assign(depsMedia(), { cours: p.cours, solde: p.solde }) : depsMedia());
    },
    /* Une cle payee au credit en dollars (credits.js, 29/09) : le cours 1 et le credit comme solde. */
    credit: (addr) => payeurDe(addr, 'credit', 'key'),
    /* Une image payee D'AVANCE (x402) : meme fonction, hors solde de jeu, au nom du payeur. */
    imageHorsSolde: ({ addr, prompt, fournisseur, n, modele, format, prixUsd }) => {
      if (!studioXai.actif() && !studioOpenai.actif()) return Promise.resolve({ ok: false, code: 503, raison: 'image generation is not switched on yet' });
      return studioMedia.images({ addr, modele, prompt, n, fournisseur, format: format || 'auto', prixUsd, canal: 'rest' }, Object.assign({}, depsMedia(), { horsSolde: true }));
    },
    /* Une video pour un agent a cle : la MEME fonction que la page (reserve,
       suivi par le serveur, cout reel a l'arrivee, tout rendu si elle echoue). */
    video: ({ addr, prompt, modele, duree, resolution, format, canal }) => {
      if (!studioXai.actif()) return Promise.resolve({ ok: false, code: 503, raison: 'video generation is not switched on yet (Grok Imagine)' });
      return studioMedia.lanceVideo({ addr, modele, prompt, duree, resolution, format: format || 'auto', canal }, depsMedia());
    },
    etatVideo: (id, addr) => studioMedia.etatVideo(id, addr),
    urlPublique: (u) => (/^\/studio\/media\/fichier\//.test(String(u)) ? MOI_URL + u : u),
    /* ask_agent en x402 (X402_AGENT=1, contrat §D) : Anthropic allume, registre des pertes. */
    agentX402: { actif: () => chatActif('anthropic'), registre: registreAgent() },
    /* L'agent paye d'avance : hors solde, Sonnet 5, les bornes x402 et le plafond dur (studio_agent). */
    agentHorsSolde: ({ addr, tache, limites, budgetUsd, prixUsd }) => {
      if (!chatActif('anthropic')) return Promise.resolve({ ok: false, code: 503, raison: 'the agent is not switched on yet' });
      const src = srcAgent();
      return studioChat.repond({ addr, modele: limites.modele, messages: [{ role: 'user', content: tache }], recherche: false, canal: 'rest' }, {
        horsSolde: true, prixUsd, actif: chatActif,
        pireCas: (mm, msgs) => studioAgent.pireCasUsd(mm, msgs, src.recherche, Object.assign({}, limites, studioAgent.jetonsDe(src))),
        fournisseur: (p) => studioAgent.repond(p, { src, limites, budgetUsd }) });
    },
    agent: ({ addr, tache, modele, canal, payeur }) => {
      if (!chatActif('anthropic')) return Promise.resolve({ ok: false, code: 503, raison: 'the agent is not switched on yet' });
      const src = srcAgent();
      const p = payeurDe(addr, payeur, 'key:ask_agent:' + modele);
      return studioChat.repond({ addr, modele, messages: [{ role: 'user', content: tache }], recherche: false, canal }, {
        cours: p.cours, solde: p.solde, actif: chatActif,
        pireCas: (mm, msgs) => studioAgent.pireCasUsd(mm, msgs, src.recherche, studioAgent.jetonsDe(src)),
        fournisseur: (p) => studioAgent.repond(p, { src }) });
    },
  });
  return agenticV;
};
/* ---- x402 : payer un outil a l'appel, sans cle ni compte (voir x402.js) ----
   ALLUME seulement si X402_PAYTO (la tresorerie du proprietaire, ou vont les
   paiements) est une adresse ET X402_CLE (le portefeuille de GAZ dedie,
   jamais celui du miroir) est posee. La cle ne quitte jamais chaineEthers :
   seule l'adresse publique du portefeuille de gaz est montree. */
let x402V;
const ETH_USD = { v: null, t: 0 };
/* L'ETH en $, 60 s en cache, partage (gaz x402, lectures Robinhood Chain) ;
   STUDIO_DEX=0 (essais) : le reglage ETH_PRIX_USD, aucune lecture reseau. */
async function ethUsdPartage() {
  if (process.env.STUDIO_DEX === '0') return Number(process.env.ETH_PRIX_USD) || null;
  if (ETH_USD.v && Date.now() - ETH_USD.t < 60000) return ETH_USD.v;
  const v = await require('./cours_chaine').ethUsd().catch(() => null);
  if (v) { ETH_USD.v = v; ETH_USD.t = Date.now(); }
  return v || ETH_USD.v;
}
const BAZAAR = new Map();   /* outil|recherche → extension bazaar du 402 (voir x402().bazaar) */
const BAZAAR_MCP = new Map();   /* outil|recherche → extension bazaar d'un appel MCP (decouverte.bazaarMcp) */
/* ---- BASE : L'USDC REGLE PAR COINBASE (lot Base, contrat §A.7 / §E, 27 septembre 2026) ----
   Allumee SEULEMENT si : x402 est allume (X402_PAYTO + X402_CLE), CDP_API_KEY_ID
   et CDP_API_KEY_SECRET sont poses, X402_BASE ne vaut pas '0', le secret se lit
   (Ed25519 ou P-256) et le payTo de Base passe getAddress(). Les paiements Base
   vont TOUJOURS a la tresorerie (X402_BASE_PAYTO, sinon X402_PAYTO) — jamais au
   portefeuille de gaz, meme avec X402_CAISSE=1 : la caisse (rachat de 5 %) ne vit
   que sur Robinhood Chain (caisse.js), et le depot n'a aucun pont. Rien n'est
   jamais journalise du secret, d'un jeton ou d'un en-tete Authorization. */
/* ---- SOLANA (etape 2 du plan « mieux que PayAI », 27/09/2026) ----
   X402_SOLANA_PAYTO : l'adresse PUBLIQUE de reception du proprietaire (jamais une
   cle). L'USDC y arrive par le facilitateur de PayAI, qui paie les frais. La
   confirmation sur la chaine passe par SOLANA_RPC_URL (sa cle n'est jamais ecrite
   dans un journal). X402_SOLANA=0 coupe. */
function solanaDepuisEnv(X) {
  const payTo = String(process.env.X402_SOLANA_PAYTO || '').trim();
  if (!payTo || process.env.X402_SOLANA === '0') return null;
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(payTo)) { console.error('[x402] X402_SOLANA_PAYTO is not a Solana address (base58, 32-44 characters) - Solana stays off'); return null; }
  const facilitateur = require('./facilitateur_cdp').cree({ sansCle: true, nom: 'payai', url: String(process.env.PAYAI_FACILITATOR_URL || 'https://facilitator.payai.network').trim(),
    journal: (l) => { if (l.statut !== 200) console.warn('[x402] PayAI (Solana) ' + l.op + ': ' + l.statut + (l.raison ? ' ' + l.raison : '') + (l.message ? ' - ' + String(l.message).slice(0, 120) : '') + ' (' + l.ms + ' ms)'); } });
  const urlRpc = String(process.env.SOLANA_RPC_URL || '').trim();
  const rpc = /^https:\/\//.test(urlRpc) ? async (methode, params) => {
    const r = await fetch(urlRpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: methode, params }), signal: AbortSignal.timeout(10000) });
    const j = await r.json();
    if (j.error) throw new Error('rpc ' + (j.error.code || '') + ' ' + String(j.error.message || '').slice(0, 80));
    return j.result;
  } : null;
  return { reseau: X.RESEAU_SOLANA, usdc: X.USDC_SOLANA, payTo, facilitateur, rpc };
}
function baseDepuisEnv(X, tresor, porteGaz) {
  const cleId = String(process.env.CDP_API_KEY_ID || '').trim();
  const secret = String(process.env.CDP_API_KEY_SECRET || '');
  if (!cleId || !secret.trim()) return null;
  if (process.env.X402_BASE === '0') { console.log('[x402] X402_BASE=0 - Base stays off'); return null; }
  const sepolia = String(process.env.X402_BASE_RESEAU || '').trim() === X.RESEAU_BASE_SEPOLIA;
  let payTo;
  try { payTo = ethers.utils.getAddress(String(process.env.X402_BASE_PAYTO || tresor).trim()); }
  catch (e) { console.error('[x402] X402_BASE_PAYTO is not a valid address - Base stays off'); return null; }
  if (porteGaz && payTo.toLowerCase() === String(porteGaz).toLowerCase()) { console.error('[x402] the Base payTo is the gas wallet - use your treasury address; Base stays off'); return null; }
  let facilitateur;
  try {
    facilitateur = require('./facilitateur_cdp').cree({ cleId, cleSecrete: secret,
      /* Le journal du facilitateur : statut, raison, duree, reseau — jamais le secret ni le jeton. */
      journal: (l) => { if (l.statut !== 200) console.warn('[x402] CDP ' + l.op + (l.renvoi ? ' (resend)' : '') + ': ' + l.statut + (l.raison ? ' ' + l.raison : '') + (l.message ? ' - ' + String(l.message).slice(0, 120) : '') + ' (' + l.ms + ' ms)'); } });
  } catch (e) { console.error('[x402] CDP_API_KEY_SECRET is not an Ed25519 or P-256 key - Base stays off'); return null; }
  /* ---- PAYAI, SECOND FACILITATEUR DE BASE (27/09/2026) ----
     Une part des paiements Base (X402_PAYAI_PART, 0,5 par defaut) est verifiee
     et reglee par PayAI : c'est ce qui inscrit nos outils dans son catalogue
     public (6 968 services, zero a nous le 27/09). Sans cle (palier gratuit,
     ~430 reglements Base) ; a court de credits il se met en pause et Coinbase
     reprend. X402_PAYAI=0 le coupe. */
  let second = null;
  if (process.env.X402_PAYAI !== '0' && !sepolia) {
    second = require('./facilitateur_cdp').cree({ sansCle: true, nom: 'payai', url: String(process.env.PAYAI_FACILITATOR_URL || 'https://facilitator.payai.network').trim(),
      journal: (l) => { if (l.statut !== 200) console.warn('[x402] PayAI ' + l.op + ': ' + l.statut + (l.raison ? ' ' + l.raison : '') + (l.message ? ' - ' + String(l.message).slice(0, 120) : '') + ' (' + l.ms + ' ms)'); } });
  }
  const partSecond = process.env.X402_PAYAI_PART !== undefined && process.env.X402_PAYAI_PART !== '' && Number.isFinite(Number(process.env.X402_PAYAI_PART)) ? Number(process.env.X402_PAYAI_PART) : 0.5;
  /* Les paiements de la maison vont toujours chez PayAI : ils inscrivent nos outils
     dans son catalogue. Le 27/09 a 19:45, 7 paiements du proprietaire depuis une
     adresse hors AI_OWNER sont partis a moitie chez Coinbase : 3 outils sur 6
     inscrits. COMPTEURS_MAISON suffit (il ne donne aucun droit). */
  return { second, partSecond, versSecond: adresseMaison, versCdp: (a) => !!AUTO_ADRESSE_BASE && String(a).toLowerCase() === AUTO_ADRESSE_BASE, reseau: sepolia ? X.RESEAU_BASE_SEPOLIA : X.RESEAU_BASE, chainId: sepolia ? 84532 : 8453,
    usdc: sepolia ? X.USDC_BASE_SEPOLIA : X.USDC_BASE, domaine: sepolia ? X.DOMAINE_USDC_BASE_SEPOLIA : X.DOMAINE_USDC_BASE,
    payTo, facilitateur, rpc: X.rpcBase(String(process.env.X402_BASE_RPC || '').trim() || (sepolia ? 'https://sepolia.base.org' : 'https://mainnet.base.org')),
    /* ESSAIS SEULEMENT : combien de temps relire la chaine apres un « en attente » (60 s par defaut,
       DOCS x402/seller/settlement-pending) — l'essai de route ne peut pas attendre une minute par cas. */
    attenteMs: Number(process.env.X402_BASE_ATTENTE_MS) > 0 ? Number(process.env.X402_BASE_ATTENTE_MS) : undefined,
    cadenceMs: Number(process.env.X402_BASE_ATTENTE_MS) > 0 ? Math.max(5, Math.floor(Number(process.env.X402_BASE_ATTENTE_MS) / 10)) : undefined };
}
/* Le registre des pertes d'ask_agent en x402 (x402_agent.js) : durable, dans DATA_DIR. */
let registreAgentV = null;
const registreAgent = () => registreAgentV || (registreAgentV = require('./x402_agent').cree({ fichier: require('path').join(cfg.DATA_DIR, 'x402_agent.json') }));
/* La sonde de Base, depuis le rappel de `listen` : tout de suite, puis toutes les 10 min (contrat §E.2). */
const BASE_SONDE_MS = 10 * 60 * 1000;
/* ---- L'INSCRIPTION AUTOMATIQUE AU CATALOGUE PAYAI (auto_inscription.js, 27/09/2026) ----
   X402_AUTO_CLE (un portefeuille DEDIE) : 3 min apres le demarrage (Base sondee,
   serveur joignable), chaque outil payable absent du catalogue PayAI est paye
   une fois, par Base, vers la tresorerie. Les outils trop chers pour le plafond
   par appel ne sont pas tentes. */
/* ---- L'AGENT QUI EMBAUCHE D'AUTRES AGENTS (embauche.js, 28/09/2026) ----
   AGENT_BUDGET_CLE : un portefeuille DEDIE, finance par le proprietaire ; le joueur est
   debite en $SWOGE sur son solde de jeu. Sans la cle, les outils ne sont pas offerts. */
let EMBAUCHE = null;
function embauche() {
  if (EMBAUCHE) return EMBAUCHE;
  /* Pas de `fetch` ici : sans lui, chaque appel part vers l'adresse IP deja verifiee
     (requeteEpinglee), jamais vers une seconde resolution DNS. */
  EMBAUCHE = require('./embauche').cree({ cle: process.env.AGENT_BUDGET_CLE, dossier: cfg.DATA_DIR, moi: MOI_URL,
    catalogue: () => require('./embauche').cataloguePayai((u, o) => fetch(u, o), String(process.env.PAYAI_FACILITATOR_URL || 'https://facilitator.payai.network').trim()),
    blockhash: () => { const xv = x402(); return xv && xv.blockhashSolana ? xv.blockhashSolana() : { ok: false, raison: 'Solana payments are not set up on this server' }; },
    /* Retrouver sur la chaine une embauche reglee sans recu du service. */
    rpcSolana: (m, p) => { const xv = x402(); if (!xv || !xv.rpcSolana) throw new Error('no Solana node'); return xv.rpcSolana(m, p); } });
  if (EMBAUCHE.actif()) {
    console.log('[agent] hiring on: pays x402 services from ' + EMBAUCHE.adresse + ' (' + EMBAUCHE.reseau + ', dedicated wallet)');
    /* Les embauches reglees sans recu avant le redemarrage : une fois, en fond. */
    setTimeout(() => { EMBAUCHE.rattrape().then((k) => { if (k) console.log('[agent] hiring: ' + k + ' paid hire(s) matched to their Solana transaction'); }).catch(() => {}); }, 15000).unref();
  }
  return EMBAUCHE;
}
/* ---- L'eSIM ACHETEE POUR LE JOUEUR (achats.js, 28/09/2026) ----
   Le meme portefeuille dedie que l'embauche ; le joueur paie en $SWOGE, apres SA
   confirmation sur la page. ACHATS=0 coupe. */
let ACHATS = null;
function achats() {
  if (ACHATS) return ACHATS;
  ACHATS = require('./achats').cree({ cle: process.env.AGENT_BUDGET_CLE, dossier: cfg.DATA_DIR,
    blockhash: () => { const xv = x402(); return xv && xv.blockhashSolana ? xv.blockhashSolana() : { ok: false, raison: 'Solana payments are not set up on this server' }; },
    rpcSolana: (m, p) => { const xv = x402(); if (!xv || !xv.rpcSolana) throw new Error('no Solana node'); return xv.rpcSolana(m, p); } });
  if (ACHATS.actif()) console.log('[agent] eSIM purchases on: the agent proposes, the player confirms (' + ACHATS.adresse + ')');
  return ACHATS;
}
/* ---- LA BOUTIQUE eSIM SANS COMPTE (boutique_esim.js, 28/09 au soir) ----
   Paye en USDC depuis le portefeuille du joueur (x402, Base ou Solana), marge ESIM_MARGE
   (1,25). Meme portefeuille d'achat, memes plafonds qu'achats.js. ACHATS=0 la ferme aussi. */
let BOUTIQUE = null;
function boutiqueEsim() {
  if (!BOUTIQUE) BOUTIQUE = require('./boutique_esim').cree({ achats: achats(), x402: () => x402(), url: MOI_URL + '/esim/buy' });
  return BOUTIQUE;
}
const RECHERCHES_ESIM = new Map();            /* empreinte d'IP → instants : 20 recherches par 10 min */
/* ---- LES IMAGES DE FOND DE LA PAGE eSIM (fonds_esim.js, 29/09) : faites UNE fois par Kling ---- */
const fondsEsim = require('./fonds_esim').cree({ kling, dossier: cfg.DATA_DIR, journal: (t) => console.log(t) });
if (process.env.ESIM_FONDS !== '0' && require.main === module) {
  setTimeout(() => { fondsEsim.prepare().then((r) => { if (r.faites) console.log('[esim] ' + r.faites + ' background picture(s) made by Kling'); }).catch(() => {}); }, 120000).unref();
}
/* ---- LA PASSERELLE DE DEPENSE DES AGENTS (passerelle.js, 28/09 au soir) ---- */
let PASSERELLE = null;
function passerelle() {
  /* Une cle payee au credit en dollars (29/09) : la passerelle debite le credit, au cours 1 (des dollars). */
  if (!PASSERELLE) PASSERELLE = require('./passerelle').cree({ embauche: () => embauche(), cles: agenticCles,
    factuPour: (addr, cle) => (cle && cle.payeur === 'credit' ? credits().factu(addr, 'pay a service through the SWOGE gateway') : factuEmbauche(addr, 'pay a service through the SWOGE gateway')),
    cours: (cle) => (cle && cle.payeur === 'credit' ? 1 : studioChat.coursSwoge()), dossier: cfg.DATA_DIR });
  return PASSERELLE;
}
/* ---- LE CATALOGUE x402 NOTE PAR NOS MESURES (sonde_services.js, 29/09) ----
   50 services sondes (sans payer) toutes les 10 min, une fois par 20 h au plus chacun ;
   premier tour 5 min apres le demarrage. SONDES_SERVICES=0 coupe. */
let SONDES = null;
function sondes() {
  if (!SONDES) SONDES = require('./sonde_services').cree({ dossier: cfg.DATA_DIR,
    catalogue: () => require('./embauche').cataloguePayai((u, o) => fetch(u, o), String(process.env.PAYAI_FACILITATOR_URL || 'https://facilitator.payai.network').trim()),
    paiements: () => (embauche().paiements ? embauche().paiements() : []) });
  return SONDES;
}
if (process.env.SONDES_SERVICES !== '0' && require.main === module) {
  const tourSondes = () => sondes().tour().catch((e) => console.error('[sondes] ' + (e && e.message || e)));
  setTimeout(tourSondes, 5 * 60e3).unref();
  setInterval(tourSondes, 10 * 60e3).unref();
}
const RECHERCHES_SERVICES = new Map();        /* empreinte d'IP → instants : 30 recherches par 10 min */
/* ---- POLYMARKET AI (poly_papier.js, 29/09) : la colonie PAPIER des marches crypto de 15 min ----
   Aucune cle, aucun ordre : des lectures publiques (gamma, carnet CLOB, Hyperliquid) toutes les
   15 s, et des achats SIMULES au prix demande. Allumee en production (demande du proprietaire,
   argent fictif, rien a proteger) ; POLY_PAPIER=0 la coupe ; jamais dans un essai qui charge
   ce fichier (require.main). Coupee, /poly/etat sert le dernier releve relu sur le disque. */
const polyPapier = require('./poly_papier').cree({ dossier: cfg.DATA_DIR });
if (process.env.POLY_PAPIER !== '0' && require.main === module) polyPapier.demarre(); else polyPapier.charge();
/* ---- LE LAUNCHPAD V4 « ZERO ALERTE » (deploiement_v4.js, 29/09) ----
   Un portefeuille DEDIE, genere sur ce serveur (cle dans DATA_DIR, jamais rendue), deploie
   SwogeFunV4 des qu'il recoit 0,002 ETH, relit ses parametres, puis lance UN jeton de test
   des qu'il recoit 10 000 $SWOGE, et lit GoPlus. Rien d'autre. /launchpad/v4 dit l'adresse
   a financer et l'etape. DEPLOIEMENT_V4=0 coupe ; jamais dans un essai (require.main). */
const deploiementV4 = require('./deploiement_v4').cree({ dossier: cfg.DATA_DIR, artefact: require('./swogefun_v4.json') });
if (process.env.DEPLOIEMENT_V4 !== '0' && require.main === module) deploiementV4.demarre(); else deploiementV4.charge();
/* Le JUMEAU WETH (29/09) : le choix « pool $SWOGE ou pool WETH », frais de lancement en ETH au
   tresor. Meme portefeuille, son propre etat (deploiement_v4weth.json), aucun achat de listage. Il n'envoie rien tant que le V4 n'a pas fini
   (liste ou erreur) : un seul signataire a la fois sur ce portefeuille. /launchpad/v4weth. */
const deploiementV4Weth = require('./deploiement_v4').cree({ dossier: cfg.DATA_DIR, artefact: require('./swogefun_v4weth.json'), nom: 'v4weth',
  pret: () => ['liste', 'erreur'].includes(deploiementV4._etat().etape) });
/* Arrete le 29/09 a 19:23 UTC (1a12f2e) avant sa mise en ligne, le temps de passer le frais du
   jumeau en ETH a la tresorerie (demande du proprietaire) ; l'artefact est desormais celui-la
   (fraisEnEth, 0,0001 ETH). DEPLOIEMENT_V4WETH=0 le coupe seul, DEPLOIEMENT_V4=0 coupe les deux. */
if (process.env.DEPLOIEMENT_V4 !== '0' && process.env.DEPLOIEMENT_V4WETH !== '0' && require.main === module) deploiementV4Weth.demarre(150e3); else deploiementV4Weth.charge();
/* ---- LANCER UN JETON V4 DEPUIS L'AGENT (lancement_v4.js, 29/09) ----
   L'agent prepare une carte ; le PORTEFEUILLE du joueur signe createToken. Une offre ne vise qu'un
   launchpad dont deploiement_v4 a relu les parametres sur la chaine (jeton de test lance ou au-dela). */
const PRETS_V4 = ['deploye', 'autorisation', 'lancement', 'jeton_test', 'enveloppe', 'appro_achat', 'achat', 'appro_vente', 'vente', 'liste'];
function launchpadPret(dep, A) {
  const e = dep.etat();
  if (!e.launchpad || !e.parametersReadBack || e.error || !PRETS_V4.includes(e.step)) return null;
  return { adresse: e.launchpad, fraisWei: A.constructeur.creationFeeWei, swoge: A.constructeur.swoge || null };
}
const lancementV4 = require('./lancement_v4').cree({
  launchpads: () => ({ swoge: launchpadPret(deploiementV4, require('./swogefun_v4.json')), eth: launchpadPret(deploiementV4Weth, require('./swogefun_v4weth.json')) }),
  /* la liste officielle d'abord (elle leve si injoignable) : « pas une copie » ne doit jamais vouloir dire « pas lu » */
  identite: async (a, s, nom) => { await actionsRh().registre(); return actionsRh().identite(a, s, nom); },
});
/* ---- LANCER UN JETON DEPUIS TELEGRAM (tg_lance.js, 03/10) ----
 * /launch dans le bot → une offre de lancementV4 et un lien a signer ; l'annonce du jeton
 * dans le chat n'est faite qu'apres relecture du recu sur la chaine. Le bot ne signe rien. */
const EVT_LANCE = new ethers.utils.Interface(['event LaunchedInstant(address indexed token, address indexed creator, address pool, uint256 lpTokenId)']);
let lecteurLance = null;
const lecteurRh = () => lecteurLance || (lecteurLance = new ethers.providers.StaticJsonRpcProvider(cfg.RPC_URL, cfg.CHAIN_ID));
const tgLance = require('./tg_lance').cree({
  propose: (e) => lancementV4.propose(e), site: SITE_URL, dossier: cfg.DATA_DIR,
  envoie: (chat, texte) => tgCommandes.envoie(chat, texte),
  lis: {
    recu: async (h) => { const x = await lecteurRh().getTransactionReceipt(h); return x && x.blockNumber && x.status === 1 ? x : null; },
    /* Seul un journal EMIS par le launchpad de l'offre compte : un faux evenement d'un autre contrat ne passe pas. */
    lancementDe: (recu, launchpad) => {
      for (const l of recu.logs || []) {
        if (String(l.address).toLowerCase() !== launchpad) continue;
        try { const e = EVT_LANCE.parseLog(l); if (e.name === 'LaunchedInstant') return { token: e.args.token, pool: e.args.pool }; } catch (x) { /* un autre journal */ }
      }
      return null;
    },
    jeton: async (adr) => { const c = new ethers.Contract(adr, ['function name() view returns (string)', 'function symbol() view returns (string)'], lecteurRh());
      return { name: await c.name(), symbol: await c.symbol() }; },
  },
});
/* ---- L'eSIM ET LA PASSERELLE DANS LE MCP (mcp_extras.js, 29/09) ---- */
let MCP_EXTRAS = null;
function mcpExtras() {
  if (!MCP_EXTRAS) MCP_EXTRAS = require('./mcp_extras').cree({ boutique: () => boutiqueEsim(), passerelle: () => passerelle(), paiementsActifs: () => embauche().actif(),
    services: process.env.SONDES_SERVICES === '0' ? null : () => sondes(), api: MOI_URL });
  return MCP_EXTRAS;
}
/** La facture d'une embauche (ou d'un achat) pour UN joueur : reserve au cours du moment, regle au prix du recu. */
function factuEmbauche(addr, quoi) {
  const dec = cfg.DECIMALS || 18;
  return {
    reserve: async (usd) => {
      const cours = await studioChat.coursSwoge();
      if (!(cours > 0)) return { ok: false, raison: 'the $SWOGE price is unavailable - nothing was charged' };
      const wei = studio.montantBaseDe(usd, cours, dec);
      if (!game.studioReserve(addr, wei)) return { ok: false, raison: 'your balance is too low to ' + (quoi || 'hire this service') + ' (' + studio.formateBase(wei, dec) + ' $SWOGE needed)' };
      return { ok: true, jeton: { wei: String(wei), cours } };
    },
    regle: async (j, usd) => {
      if (!j) return;
      const fw = usd > 0 ? studio.montantBaseDe(usd, j.cours, dec) : 0n;
      const s2 = game.studioRegle(addr, j.wei, String(fw));
      persistSoon(); toAddr(addr, { type: 'balance', balance: s2 });
    },
  };
}

/* ---- LE CREDIT EN DOLLARS (credits.js, 29/09) ----
   « Le $SWOGE devrait etre une option » (proprietaire) : une signature USDC (Base ou
   Solana) recharge un credit en dollars ; l'agent, le chat et les embauches de l'agent
   s'y debitent au cout reel. Le credit est celui de l'adresse de SESSION. */
let CREDITS = null;
function credits() {
  if (!CREDITS) CREDITS = require('./credits').cree({ dossier: cfg.DATA_DIR, x402: () => x402(), url: MOI_URL + '/credit/topup' });
  return CREDITS;
}
/* ---- LE CREDIT RECHARGE EN SOL OU EN USDT (credit_depot.js, 14/10/2026) ----
   Une adresse de depot STRICTE de Relay, livree en USDC a la tresorerie de Base : le MEME payTo
   que x402 Base (X402_BASE_PAYTO, sinon X402_PAYTO), relu ici sans exiger la cle CDP (ce chemin
   ne passe par aucun facilitateur). Le recu se lit sur X402_BASE_RPC (mainnet.base.org sinon).
   Eteint sans RELAY_API_KEY (/requests/v3 ne montre que les demandes de notre cle), sans payTo
   valide, sur Base Sepolia, ou si payTo est le portefeuille de gaz. CREDIT_DEPOT=0 coupe. */
let DEPOT = null;
function depot() {
  if (DEPOT) return DEPOT;
  let payTo = null;
  const brut = String(process.env.X402_BASE_PAYTO || process.env.X402_PAYTO || '').trim();
  try { if (brut) payTo = ethers.utils.getAddress(brut); } catch (e) { console.error('[depot] the Base payTo is not a valid address - SOL/USDT top-ups stay off'); }
  if (String(process.env.X402_BASE_RESEAU || '').trim() === 'eip155:84532') payTo = null;
  if (process.env.CREDIT_DEPOT === '0') payTo = null;
  /* Le portefeuille de gaz, lu de sa cle sans construire x402 (x402() a des effets au demarrage). */
  try { const cle = String(process.env.X402_CLE || '').trim(); if (payTo && cle && new ethers.Wallet(cle).address.toLowerCase() === payTo.toLowerCase()) { console.error('[depot] the Base payTo is the gas wallet - SOL/USDT top-ups stay off'); payTo = null; } } catch (e) { /* cle illisible : x402 la refuse aussi */ }
  const X = require('./x402');
  DEPOT = require('./credit_depot').cree({ dossier: cfg.DATA_DIR, credits: credits(), payTo, api: cfg.RELAY_API, cle: cfg.RELAY_API_KEY,
    rpc: X.rpcBase(String(process.env.X402_BASE_RPC || '').trim() || 'https://mainnet.base.org'),
    cadenceMs: Number(process.env.CREDIT_DEPOT_CADENCE_MS) > 0 ? Number(process.env.CREDIT_DEPOT_CADENCE_MS) : undefined,
    tourMs: Number(process.env.CREDIT_DEPOT_TOUR_MS) > 0 ? Number(process.env.CREDIT_DEPOT_TOUR_MS) : undefined });
  return DEPOT;
}
/* ---- LE DEPOT AUX PARIS EN SOL, USDT OU ETH (bet_depot.js, 17/10/2026) ----
   Une adresse de depot STRICTE de Relay, livree en $SWOGEBET au COFFRE DES PARIS
   (BET_VAULT_ADDRESS) sur Robinhood Chain ; le recu se lit sur RPC_URL. 95 % de ce qui arrive va
   au solde de paris de la session par game.creditBetDeposit (seenTx, journal 'depb', etat sauve
   aussitot) ; le reste (BET_DEPOT_FRAIS_BPS, 500 par defaut) reste dans le coffre. Eteint sans
   RELAY_API_KEY, sans coffre valide, si BET_DEPOT=0, ou si le jeu ne compte pas en 18 decimales
   (decimals() du $SWOGEBET lu sur la chaine le 17/10 = 18). */
let BET_DEPOT = null;
function betDepot() {
  if (BET_DEPOT) return BET_DEPOT;
  let vault = null;
  const brut = String(cfg.BET_VAULT_ADDRESS || '').trim();
  try { if (brut) vault = ethers.utils.getAddress(brut); } catch (e) { console.error('[betdepot] BET_VAULT_ADDRESS is not a valid address - SOL/USDT/ETH bet deposits stay off'); }
  const raisons = [];
  if (!vault) raisons.push('no valid BET_VAULT_ADDRESS');
  if (!cfg.RELAY_API_KEY) raisons.push('no RELAY_API_KEY');
  if (process.env.BET_DEPOT === '0') { raisons.push('BET_DEPOT=0'); vault = null; }
  if (cfg.DECIMALS !== require('./bet_depot').DECIMALES_JETON) { raisons.push('game decimals differ from the token'); vault = null; }
  if (Number(cfg.CHAIN_ID) !== 4663) { raisons.push('CHAIN_ID is not Robinhood Chain'); vault = null; }
  const B = require('./bet_depot');
  const fraisBps = B.lisFrais(process.env.BET_DEPOT_FRAIS_BPS);
  if (fraisBps === null) console.error('[betdepot] BET_DEPOT_FRAIS_BPS is not an integer 0..' + B.FRAIS_MAX_BPS + ' - no new bet deposit orders (open ones still credited at their own fee)');
  BET_DEPOT = B.cree({ dossier: cfg.DATA_DIR, vault, jeton: cfg.SWOGEBET_TOKEN, api: cfg.RELAY_API, cle: cfg.RELAY_API_KEY, fraisBps,
    rpc: require('./x402').rpcBase(cfg.RPC_URL),
    credite: ({ player, amountWei, tx }) => {
      const fait = game.creditBetDeposit({ player, amount: ethers.BigNumber.from(amountWei), tx });
      if (fait) {
        persist();
        console.log(`[deposit bet relay] ${player} +${amountWei} (${tx})`);
        toAddr(player, { type: 'betDeposit', betBalance: game.betBalanceStr(player) });
      }
      return fait;
    },
    dejaVu: (k) => game.seenTx.has(k),
    estMaison: (a) => game.estMaison(a),
    cadenceMs: Number(process.env.BET_DEPOT_CADENCE_MS) > 0 ? Number(process.env.BET_DEPOT_CADENCE_MS) : undefined,
    tourMs: Number(process.env.BET_DEPOT_TOUR_MS) > 0 ? Number(process.env.BET_DEPOT_TOUR_MS) : undefined });
  console.log(BET_DEPOT.actif() ? '[betdepot] on: SOL/USDT/ETH deposit addresses deliver $SWOGEBET to the bet vault, fee ' + (fraisBps === null ? 'unreadable - new orders off' : fraisBps + ' bps')
    : '[betdepot] off (' + (raisons.join(', ') || 'not configured') + ') - SOL/USDT/ETH bet deposits are not offered');
  return BET_DEPOT;
}
/** Qui paie une reponse de l'agent ou du chat : le credit en dollars ('credit') ou le solde $SWOGE (defaut). */
function payeurDe(addr, payeur, quoi) {
  if (payeur === 'credit') {
    const s = credits().soldeChat(quoi);
    return { credit: true, cours: s.cours, solde: { reserve: s.reserve, regle: s.regle }, factu: (q) => credits().factu(addr, q) };
  }
  return { credit: false, cours: () => studioChat.coursSwoge(), factu: (q) => factuEmbauche(addr, q),
    solde: { reserve: (a, w) => game.studioReserve(a, w), regle: (a, rw, fw) => { const s2 = game.studioRegle(a, rw, fw); persistSoon(); toAddr(a, { type: 'balance', balance: s2 }); return s2; } } };
}
/** Une reponse payee au credit : ses montants en dollars, jamais sous les noms $SWOGE (la page les lirait comme tels). */
function enCredit(r, addr) {
  if (!r) return r;
  const o = Object.assign({}, r, { payeur: 'credit', creditUsd: credits().soldeUsd(addr) });
  if (r.requisSwoge) o.requisUsd = Number(r.requisSwoge);
  delete o.solde; delete o.factureSwoge; delete o.requisSwoge;
  if (o.code === 402 && o.requisUsd) o.raison = 'your dollar credit is too low for this ($' + o.requisUsd.toFixed(2) + ' is reserved while it runs, you pay only what is used)';
  return o;
}

const STORE = { v: null, t: 0 };               /* /agentic/store, 60 s */
/* ---- L'AGENT PASSPORT (passeport.js, 29/09) : cle Ed25519 DEDIEE, aucun fonds ---- */
let PASSEPORTS = null;
function passeports() {
  if (!PASSEPORTS) PASSEPORTS = require('./passeport').cree({ dossier: cfg.DATA_DIR, cles: agenticCles,
    audit: (addr, id) => passerelle().audit(addr, id, 100000), api: MOI_URL, site: SITE_URL });
  return PASSEPORTS;
}
let AUTO_INSCRIPTION = null, AUTO_BAZAAR = null;
/* ---- LE BAZAAR DE COINBASE (X402_AUTO_CLE_BASE, 28/09 au soir) ----
   18 980 services, 4 des notres : il n'inscrit qu'au reglement par Coinbase, et la
   maison regle chez PayAI. Un portefeuille Base DEDIE, aiguille vers Coinbase
   (versCdp), paie une fois chaque outil absent du Bazaar. Memes garde-fous que
   X402_AUTO_CLE (notre serveur, notre tresorerie, 0,03 $ par appel, 0,20 $ en tout),
   son propre etat (auto_inscription_bazaar.json). Une cle Solana est refusee. */
function demarreAutoBazaar(x) {
  if (!process.env.X402_AUTO_CLE_BASE || AUTO_BAZAAR) return;
  const AI = require('./auto_inscription');
  if (!AUTO_ADRESSE_BASE) { console.error('[x402] X402_AUTO_CLE_BASE must be an EVM private key (Base) - Bazaar listing off'); return; }
  const D = require('./decouverte'), A = require('./agentic');
  const maxAppel = () => (Number(process.env.AUTO_MAX_APPEL_USD) > 0 ? Number(process.env.AUTO_MAX_APPEL_USD) : 0.03);
  AUTO_BAZAAR = AI.cree({ nom: 'bazaar', cle: process.env.X402_AUTO_CLE_BASE, api: MOI_URL, payTo: x.basePayTo, fetch: (u, o) => fetch(u, o), dossier: cfg.DATA_DIR,
    exemples: D.EXEMPLES_ENTREE, prepares: PREPARES_INSCRIPTION,
    outils: () => A.definitions({ recherche: chatActif('perplexity') }).map((d) => d.name)
      .filter((nom) => agentic().x402Payable(nom) && (Number(A.prixX402Usd(nom, D.EXEMPLES_ENTREE[nom] || {})) || 0) + 0.001 <= maxAppel()),
    inscrits: () => AI.inscritsCdp(MOI_URL, (u, o) => fetch(u, o)),
    journal: (l) => console.log('[x402] Bazaar listing ' + l.outil + ': ' + (l.ok ? 'paid ' + l.usd + ' $' + (l.tx ? ' (' + l.tx + ')' : '') : 'not paid - ' + l.raison)) });
  console.log('[x402] Bazaar listing on, paying in USDC on Base from ' + AUTO_BAZAAR.adresse + ' (dedicated wallet, settled by Coinbase)');
  /* La sonde de Base est asynchrone : on juge qu'elle est allumee au moment du passage, pas au demarrage
     (sans offre Base dans le 402, chaque outil userait un de ses deux essais pour rien). */
  setTimeout(() => {
    if (!x.baseActif || !x.baseActif()) { console.error('[x402] Base is off - Bazaar listing waits for the next start'); return; }
    AUTO_BAZAAR.passe().then((r) => console.log('[x402] Bazaar listing done: ' + JSON.stringify(r).slice(0, 400)))
      .catch((e) => console.error('[x402] Bazaar listing: ' + (e && e.message || e)));
  }, 4 * 60e3).unref();
}
/* fair_draw : l'exemple publie ne designe aucun engagement vivant (28/09 : 2 essais, 2 echecs,
   rien regle). Un engagement frais, pris juste avant de payer ; l'exemple publie ne change pas. */
const PREPARES_INSCRIPTION = { fair_draw: { version: 'engagement-vivant-1', args: (a) => Object.assign(a, { commitment_id: hasardProuvable.engage().commitment_id }) } };
function demarreAutoInscription(x) {
  demarreAutoBazaar(x);
  if (!process.env.X402_AUTO_CLE || AUTO_INSCRIPTION) return;
  const AI = require('./auto_inscription');
  const D = require('./decouverte'), A = require('./agentic');
  const maxAppel = () => (Number(process.env.AUTO_MAX_APPEL_USD) > 0 ? Number(process.env.AUTO_MAX_APPEL_USD) : 0.03);
  const sol = (AI.portefeuille(process.env.X402_AUTO_CLE) || {}).type === 'solana';
  AUTO_INSCRIPTION = AI.cree({ cle: process.env.X402_AUTO_CLE, api: MOI_URL, payTo: x.basePayTo, payToSolana: x.solanaPayTo,
    blockhash: () => x.blockhashSolana(), fetch: (u, o) => fetch(u, o), dossier: cfg.DATA_DIR,
    exemples: D.EXEMPLES_ENTREE,
    prepares: PREPARES_INSCRIPTION,
    outils: () => A.definitions({ recherche: chatActif('perplexity') }).map((d) => d.name)
      .filter((nom) => agentic().x402Payable(nom) && !(sol && nom === 'ask_agent') && (Number(A.prixX402Usd(nom, D.EXEMPLES_ENTREE[nom] || {})) || 0) + (sol ? 0.002 : 0.001) <= maxAppel()),
    inscrits: () => AI.inscritsPayai(MOI_URL, (u, o) => fetch(u, o), String(process.env.PAYAI_FACILITATOR_URL || 'https://facilitator.payai.network').trim()),
    journal: (l) => console.log('[x402] auto-listing ' + l.outil + ': ' + (l.ok ? 'paid ' + l.usd + ' $' + (l.tx ? ' (' + l.tx + ')' : '') : 'not paid - ' + l.raison)) });
  if (!AUTO_INSCRIPTION.adresse) { console.error('[x402] X402_AUTO_CLE is not a valid private key - auto-listing off'); return; }
  console.log('[x402] auto-listing on, paying in USDC on ' + (sol ? 'Solana' : 'Base') + ' from ' + AUTO_INSCRIPTION.adresse + ' (dedicated wallet)');
  setTimeout(() => AUTO_INSCRIPTION.passe().then((r) => console.log('[x402] auto-listing done: ' + JSON.stringify(r).slice(0, 400)))
    .catch((e) => console.error('[x402] auto-listing: ' + (e && e.message || e))), 3 * 60e3).unref();
}
function demarreBase() {
  const x = x402();
  if (!x || !x.sondeBase) return;
  const sonde = () => x.sondeBase().then(() => {
    /* La preuve de propriete de l'adresse de Base : sans elle, on le dit (contrat §E.2.2, §G.2). */
    if (x.baseActif() && !preuvesX402().length) console.warn('[x402] no ownership proof for ' + x.basePayTo + ' - confirm you control this address on Base');
  }).catch((e) => console.error('[x402] Base probe: ' + (e && e.message || e)));
  if (!x.basePayTo && !x.solanaPayTo) return;
  sonde();
  setInterval(sonde, BASE_SONDE_MS).unref();
  demarreAutoInscription(x);
}
const x402 = () => {
  if (x402V !== undefined) return x402V;
  const payTo = String(process.env.X402_PAYTO || '').trim(), cle = String(process.env.X402_CLE || '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(payTo) || !cle) { x402V = null; return x402V; }
  const X = require('./x402');
  let chaine;
  /* L'USDG (Global Dollar) est accepte par defaut ; X402_USDG=0 le coupe, une autre adresse le remplace. */
  const usdg = process.env.X402_USDG === '0' ? null : (/^0x[0-9a-fA-F]{40}$/.test(String(process.env.X402_USDG || '')) ? process.env.X402_USDG : X.USDG);
  try { chaine = X.chaineEthers({ rpc: process.env.X402_RPC || cfg.RPC_URL, cle, asset: cfg.SWOGE_TOKEN, usdg }); }
  catch (e) { console.error('[x402] X402_CLE is not a usable private key — x402 stays off'); x402V = null; return x402V; }
  if (chaine.porteGaz.toLowerCase() === payTo.toLowerCase()) console.warn('[x402] X402_PAYTO is the gas wallet itself — use your treasury address');
  /* ---- LA CAISSE AUTOMATIQUE (caisse.js ; decision du proprietaire, 26 septembre 2026) ----
     X402_CAISSE=1 : les agents paient le portefeuille de GAZ (sa cle est ici :
     c'est ce qui rend tout automatique), qui rachete 5 % en $SWOGE et verse tout
     a la tresorerie (X402_PAYTO) chaque heure. Sans elle, ils paient la tresorerie. */
  const enCaisse = process.env.X402_CAISSE === '1' && usdg;
  const destinataire = enCaisse ? chaine.porteGaz : payTo;
  const JOURNAL = require('path').join(cfg.DATA_DIR, 'x402.jsonl');
  const base = baseDepuisEnv(X, payTo, chaine.porteGaz);
  const solana = solanaDepuisEnv(X);
  /* Le prix du gaz, garde 30 s : un devis sans cle (gratuit, 60 par minute et
     par IP) ne doit pas faire un appel RPC chacun. Le reglement, lui, relit le
     prix au moment d'envoyer (chaineEthers.regle), jamais celui-ci. */
  const GP = { v: null, t: 0 };
  const gazPrix = async () => {
    if (GP.v && Date.now() - GP.t < 30000) return GP.v;
    const v = await chaine.gazPrix(); GP.v = v; GP.t = Date.now(); return v;
  };
  x402V = X.cree({
    asset: cfg.SWOGE_TOKEN, usdg, payTo: destinataire, chaine: Object.assign({}, chaine, { gazPrix }),
    note: noteCompteur,
    cours: () => studioChat.coursSwoge(),
    /* L'ETH en $ (pour le gaz), 60 s en cache ; STUDIO_DEX=0 (essais) : le reglage ETH_PRIX_USD, aucune lecture reseau. */
    ethUsd: () => ethUsdPartage(),
    prixOutilUsd: (o, a) => (o === 'esim' ? boutiqueEsim().prixUsd(a) : o === 'credit' ? credits().prixUsd(a) : require('./agentic').prixX402Usd(o, a)),
    /* Base (USDC, Coinbase) : null sans cle CDP valide — tout est alors comme avant. */
    base,
    /* Solana (USDC, PayAI) : null sans X402_SOLANA_PAYTO. */
    solana,
    /* La premiere phrase de l'outil ouvre resource.description (Base allumee) ; les
       details de service (bazaar.md « Service Metadata on `resource` »). */
    description: (o) => (o === 'esim' ? 'Use this to buy a travel data eSIM (data only, no phone number) from SWOGE, paid in USDC; the activation code comes back with the answer.'
      : o === 'credit' ? 'Use this to top up your SWOGE AI dollar credit, paid in USDC; the credit pays AI answers at real cost.'
      : (require('./agentic').definitions({ recherche: !!chatActif('perplexity') }).find((d) => d.name === o) || {}).description || ''),
    service: { nom: 'SwogeAgentic', etiquettes: (o) => require('./decouverte').ETIQUETTES_OUTIL[o] || [], icone: require('./decouverte').ICONE },
    /* ask_agent en x402 (X402_AGENT=1) : 150 s de travail au plus, 3 en vol, payeurs
       bloques et pertes au registre durable (x402_agent.js). */
    agent: {
      dureeMaxS: studioAgent.LIMITES_X402.dureeMaxS,
      enVolMax: require('./agentic').agentEnVolMax(),
      bloque: (a) => registreAgent().estBloque(a),
      nonRegle: (from, cout, raison) => {
        registreAgent().perte(cout, raison); registreAgent().bloque(from);
        const H = studioChat.MESURE.horsSolde; H.nonRegles++; H.coutNonRegleUsd += Number(cout) || 0;
        console.warn('[x402] ask_agent served but not collected (' + String(raison || '').slice(0, 60) + ') - payer paused 24 h, loss $' + (Number(cout) || 0).toFixed(4));
      },
    },
    /* L'extension `bazaar` du 402 (decouverte.bazaar) : schemas d'entree et de
       sortie, exemple d'entree FIXE (jamais les arguments de l'acheteur). Audit
       AgentCash du 26 septembre 2026 : 16 erreurs, toutes la ; essai local avec
       elle : 0, en-tete PAYMENT-REQUIRED de scan_token 6 481 caracteres. Gardee
       par outil : la definition ne change qu'avec la recherche (Perplexity). */
    bazaar: (o) => {
      const rech = !!chatActif('perplexity'), k = o + '|' + rech;
      if (!BAZAAR.has(k)) {
        const def = require('./agentic').definitions({ recherche: rech }).find((d) => d.name === o);
        BAZAAR.set(k, def ? require('./decouverte').bazaar(o, def) : null);
      }
      return BAZAAR.get(k);
    },
    /* Le journal des reglements, ecrit AVANT la reponse (synchrone) : c'est le
       releve de l'argent recu, et la source du gaz mesure (gazEtat). En
       asynchrone, une lecture de /agentic/x402 juste apres un paiement voyait
       une mesure de moins — x402_route.test.js, 26 septembre 2026 : 1 execution
       sur 3 lisait 2 mesures au lieu de 3. Une ligne de ~250 octets par
       paiement : rien a gagner a la differer. */
    journal: (l) => { try { fs.appendFileSync(JOURNAL, JSON.stringify(l) + '\n'); } catch (e) { console.error('[x402] journal write failed: ' + (e && e.code || e)); } },
  });
  x402V.porteGaz = chaine.porteGaz;
  x402V.basePayTo = base ? base.payTo : null;
  x402V.baseReseau = base ? base.reseau : null;
  x402V.baseUsdc = base ? base.usdc : null;
  x402V.solanaPayTo = solana ? solana.payTo : null;
  x402V.soldeGaz = () => chaine.soldeGaz();
  x402V.gazPrix = gazPrix;
  /* La veille du portefeuille de gaz (voir gazEtat) : une minute apres le
     demarrage, puis toutes les 10 min — l'alerte part meme si personne ne lit /agentic/x402. */
  const veilleGaz = () => gazEtat().catch((e) => console.error('[x402] gas check: ' + (e && e.message || e)));
  setTimeout(veilleGaz, 60000).unref();
  setInterval(veilleGaz, GAZ_RELU_MS).unref();
  x402V.payTo = destinataire;
  x402V.tresor = payTo;
  x402V.usdg = usdg;
  x402V.journalFichier = JOURNAL;
  x402V.preuveAuto = null;
  if (enCaisse) {
    const K = require('./caisse');
    const JC = require('path').join(cfg.DATA_DIR, 'caisse.jsonl');
    x402V.caisse = K.cree({ chaine: K.chaineEthers({ wallet: chaine.wallet, routeur: K.ROUTEUR2 }), tresor: payTo, usdg, swoge: cfg.SWOGE_TOKEN,
      weth: require('./cours_chaine').WETH, fichier: require('path').join(cfg.DATA_DIR, 'caisse.json'), enFile: x402V.enFile,
      journal: (l) => fs.appendFile(JC, JSON.stringify(l) + '\n', () => {}) });
    const tourne = () => x402V.caisse.tour().catch((e) => console.error('[caisse] ' + (e && e.message || e)));
    setTimeout(tourne, Math.max(1000, Number(process.env.X402_CAISSE_PREMIER_MS || 120000))).unref();
    setInterval(tourne, Math.max(60000, Number(process.env.X402_CAISSE_MS || 3600000))).unref();
    /* La preuve de propriete : la caisse EST le payTo, le serveur signe l'origine lui-meme. */
    chaine.signe(require('./decouverte').origine(MOI_URL)).then((sig) => { x402V.preuveAuto = sig; }).catch(() => {});
    console.log('[x402] on — CAISSE: payments to the gas wallet ' + chaine.porteGaz + ', ' + Math.round(K.PART() * 100) + '% buys back $SWOGE, everything swept hourly to ' + payTo);
  } else console.log('[x402] on — payments to ' + payTo + ', gas paid by ' + chaine.porteGaz);
  return x402V;
};
/* ---- SE FAIRE TROUVER (voir decouverte.js) ----
   Les prix affiches dans /openapi.json : le prix x402 REEL du moment (prix de
   l'outil + gaz mesure, au moins 0,02 $), fixe ; un intervalle seulement pour
   generate_image, dont le prix depend de la demande. Avant (jusqu'a l'audit du
   26 septembre 2026) : un maximum a dix fois le gaz, 0,157 $ affiches pour une
   lecture a 0,01 $ — voir decouverte.prixX402Annonces. */
async function prixDecouverte() {
  const x = x402();
  if (!x) return {};
  const A = require('./agentic');
  const noms = A.definitions({ recherche: chatActif('perplexity') }).map((d) => d.name).filter((nom) => agentic().x402Payable(nom));
  return require('./decouverte').prixX402Annonces({ noms, prix: (nom, args) => x.prix(nom, args), base: A.prixX402Usd, minUsd: require('./x402').MIN_USD });
}
/* La preuve de propriete : posee par le proprietaire (X402_PREUVE, signature
   EIP-191 de l'origine par la tresorerie), verifiee ici, publiee seulement juste. */
/* Lot Base (27 septembre 2026) : une preuve vaut pour N'IMPORTE laquelle de nos adresses de
   reception — payTo de Robinhood, payTo de Base, tresorerie. */
const preuvesX402 = () => {
  const x = x402();
  if (!x) return [];
  const D = require('./decouverte');
  const brut = [process.env.X402_PREUVE, x.preuveAuto].filter(Boolean).join(',');
  const orig = D.origine(MOI_URL);
  const vues = new Set();
  for (const a of [x.payTo, x.basePayTo, x.tresor].filter(Boolean)) for (const p of D.preuvesValides(brut, orig, a)) vues.add(p);
  return [...vues];
};

/* L'etat PUBLIC de x402 : reseau, jeton, tresorerie, adresse du portefeuille
   de gaz et son solde, compteurs. Jamais la cle. `detail` : les prix du moment
   et le gaz mesure (route /agentic/x402). */
async function x402Etat(detail) {
  const X = require('./x402');
  const x = x402();
  if (!x) return { actif: false };
  const assets = [];
  /* Lot Base (27 septembre 2026) : `network`, `payTo`, `asset` restent tels quels (la page
     swogeagentic_api.html lit x.network et x.payTo) ; chaque actif dit son reseau ; l'USDC
     de Base d'abord quand Base est allumee ; `networks` = les reseaux ALLUMES. */
  const baseOn = !!(x.baseActif && x.baseActif());
  if (baseOn) assets.push({ symbol: 'USDC', network: x.baseReseau, asset: x.baseUsdc, decimals: X.DECIMALES_USDC, assetTransferMethod: 'eip3009',
    name: x.baseReseau === X.RESEAU_BASE ? X.DOMAINE_USDC_BASE.name : X.DOMAINE_USDC_BASE_SEPOLIA.name, version: '2' });
  if (x.usdg) assets.push({ symbol: 'USDG', network: X.RESEAU, asset: x.usdg, decimals: X.DECIMALES_USDG, assetTransferMethod: 'eip3009', name: X.DOMAINE_USDG.name, version: X.DOMAINE_USDG.version });
  assets.push({ symbol: 'SWOGE', network: X.RESEAU, asset: cfg.SWOGE_TOKEN, decimals: 18, assetTransferMethod: 'permit2', name: X.DOMAINE_JETON.name, version: X.DOMAINE_JETON.version });
  const MB = x.MESURE.base || {};
  const e = { actif: true, x402Version: X.X402_VERSION, scheme: 'exact', network: X.RESEAU, asset: cfg.SWOGE_TOKEN, payTo: x.payTo, tresor: x.tresor, assets,
              assetTransferMethod: 'permit2', permit2: X.PERMIT2, proxy: X.PROXY, minimumUsd: X.MIN_USD, header: 'PAYMENT-SIGNATURE',
              networks: (baseOn ? [x.baseReseau] : []).concat([X.RESEAU]),
              base: { actif: baseOn, network: x.baseReseau || X.RESEAU_BASE, payTo: x.basePayTo || null, facilitateur: 'cdp', etat: x.basePayTo ? (MB.etat || 'off') : 'off',
                      /* le second facilitateur (PayAI) : son etat et, par facilitateur, verifies/payes/replis */
                      second: MB.second ? { nom: MB.second.nom, etat: MB.second.etat, raison: MB.second.raison } : null, parFacilitateur: MB.parFacilitateur || {} },
              /* Solana (etape 2) : l'USDC regle par PayAI, les frais payes par son feePayer ; confirmes = relus sur la chaine. */
              solana: x.solanaPayTo ? { actif: !!(x.solanaActif && x.solanaActif()), network: X.RESEAU_SOLANA, asset: X.USDC_SOLANA, payTo: x.solanaPayTo, facilitateur: 'payai',
                etat: (x.MESURE.solana || {}).etat, raison: (x.MESURE.solana || {}).raison, feePayer: (x.MESURE.solana || {}).feePayer,
                confirmes: (x.MESURE.solana || {}).confirmes, nonConfirmes: (x.MESURE.solana || {}).nonConfirmes, exclus: X.SOLANA_EXCLUS,
                compteUsdc: (x.MESURE.solana || {}).compteUsdc, compteExiste: (x.MESURE.solana || {}).compteExiste,
                /* 13/10 : les reglements « en attente » retenus, rattrapes a la reprise (transaction relue), reprises refusees. */
                retenus: (x.MESURE.solana || {}).retenus, rattrapes: (x.MESURE.solana || {}).rattrapes, rattrapageRefuse: (x.MESURE.solana || {}).rattrapageRefuse } : null,
              autoInscription: AUTO_INSCRIPTION ? AUTO_INSCRIPTION.etat() : null,
              autoBazaar: AUTO_BAZAAR ? AUTO_BAZAAR.etat() : null,
              /* L'agent qui embauche (embauche.js) : adresse publique, depense du jour, plafonds. */
              embauche: embauche().etat(),
              achats: achats().etat(),
              /* Les lancements de Base (base_lancements.js) : bloc lu, reference mesuree, erreurs du noeud. */
              baseLancements: baseLancements.etat(),
              agent: { actif: agentic().x402Payable('ask_agent') } };
  if (!detail) return e;
  const g = x.MESURE.gasUsed.slice().sort((a, b) => a - b);
  /* Le solde du portefeuille de gaz : relu au plus toutes les 10 min (gazEtat). */
  const gaz = await gazEtat();
  const soldeGazEth = gaz ? gaz.soldeEth : null;
  const outils = [];
  for (const d of require('./agentic').definitions({ recherche: chatActif('perplexity') })) {
    if (!agentic().x402Payable(d.name)) continue;
    /* Une image : le prix de la demande la plus courante (Grok, Quality, 1 image) ; le 402 donne celui de CHAQUE demande. */
    const p = await x.prix(d.name, d.name === 'generate_image' ? { prompt: '' } : undefined).catch(() => null);
    /* `usd` (Robinhood) peut etre null quand son RPC se tait : `usdBase` reste. */
    outils.push({ name: d.name, usd: p ? p.usd : null, gazUsd: p ? p.gazUsd : null, amount: p ? p.montant : null, amountUsdg: p ? p.montantUsdg : null,
      usdBase: p ? p.usdBase : null, amountBase: p ? p.montantBase : null });
  }
  /* Ce qui a ete encaisse, par jeton, relu dans le journal (il survit aux redemarrages) :
     c'est la base d'un rachat de $SWOGE avec l'USDG recu. */
  const encaisse = {};
  try {
    for (const l of fs.readFileSync(x.journalFichier, 'utf8').split('\n')) {
      if (!l.trim()) continue;
      let j; try { j = JSON.parse(l); } catch (err) { continue; }
      /* Par reseau ET actif : avant, tout ce qui n'etait pas l'USDG comptait en $SWOGE a 18 decimales
         (l'USDC de Base se serait lu ~0). */
      const net = j.network || X.RESEAU;
      const k = net !== X.RESEAU ? 'USDC_BASE' : String(j.asset || cfg.SWOGE_TOKEN).toLowerCase() === String(x.usdg || '').toLowerCase() ? 'USDG' : 'SWOGE';
      const c = (encaisse[k] = encaisse[k] || { paiements: 0, unites: 0n });
      c.paiements++; c.unites += BigInt(j.montant || 0);
    }
  } catch (err) { /* pas encore de journal */ }
  const ethersU = require('ethers').utils;
  for (const k of Object.keys(encaisse)) encaisse[k] = { paiements: encaisse[k].paiements, montant: ethersU.formatUnits(encaisse[k].unites.toString(), k === 'SWOGE' ? 18 : 6), decimales: k === 'SWOGE' ? 18 : 6 };
  const med = (l) => { const t = (l || []).slice().sort((a, b) => a - b); return t.length ? t[Math.floor(t.length / 2)] : null; };
  const gazParMethode = {};
  for (const [m, l] of Object.entries(x.MESURE.gazParMethode)) gazParMethode[m] = { n: l.length, median: med(l) };
  return Object.assign(e, { porteGaz: x.porteGaz, soldeGazEth, gaz, outils, encaisse, gazParMethode,
    caisse: x.caisse ? x.caisse.vue() : { actif: false },
    images: studioMedia.MESURE.horsSolde,
    /* ask_agent en x402 : cout reel contre prix, arrets par le plafond, servi sans encaisser, registre des 24 h. */
    agent: Object.assign({ actif: agentic().x402Payable('ask_agent'), prixUsd: require('./agentic').agentX402Allume() ? require('./agentic').prixAgentX402Usd() : null,
      plafondUsd: require('./agentic').budgetAgentUsd(), perteJourMaxUsd: require('./agentic').perteJourUsd() }, studioChat.MESURE.horsSolde, registreAgent().vue()),
    base: Object.assign({}, e.base, { raison: MB.raison || null, derniereSonde: MB.derniereSonde || null, bazaar: MB.bazaar || null }),
    mesure: { devis: x.MESURE.devis, payes: x.MESURE.payes, refuses: x.MESURE.refuses, echecsReglement: x.MESURE.echecsReglement,
              gasUsedN: g.length, gasUsedMedian: g.length ? g[Math.floor(g.length / 2)] : null, gazUnitesEstimees: X.GAZ_UNITES,
              parReseau: Object.fromEntries(Object.entries(x.MESURE.parReseau || {}).map(([k, v]) => [k, { devis: v.devis, payes: v.payes, refuses: v.refuses,
                echecsReglement: v.echecsReglement, enAttente: v.enAttente, msVerifyMedian: med(v.msVerify), msSettleMedian: med(v.msSettle), n: v.msSettle.length }])) } });
}
/* ---- L'ALERTE DU GAZ (26 septembre 2026) ----
   Audit du jour : 0,003 ETH sur le portefeuille de gaz, soit ~550 reglements
   (170 000 a 226 000 gaz mesures par reglement USDG EIP-3009 sur la chaine
   4663, 0,0125 a 0,0167 $ chacun) — et aucune alerte : a sec, chaque paiement
   serait refuse (x402 gazOk) sans que personne le sache.
   paiementsRestants = solde / (gaz MOYEN mesure par reglement × prix du gaz).
   Le gaz moyen est relu dans DATA_DIR/x402.jsonl (durable : chaque reglement y
   note son gasUsed) ; sans aucune mesure, 200 000 (x402.GAZ_UNITES, la borne
   estimee) — `source` dit laquelle. Le reglement paie le prix LU +20 %
   (chaineEthers.regle) : le compte est donc un plafond, pas un plancher.
   Sous GAZ_ALERTE_PAIEMENTS (200, X402_GAZ_ALERTE ; choix de depart, pas une
   mesure : ~1 jour de marge a 200 paiements/jour) : console.warn a chaque
   relecture du solde, et une notification Telegram par 24 h au plus
   (l'heure de la derniere est gardee sur le disque : un redemarrage ne la
   renvoie pas). Le solde est relu au plus toutes les 10 min. */
const GAZ_ALERTE_PAIEMENTS = Math.max(1, Number(process.env.X402_GAZ_ALERTE || 200));
const GAZ_RELU_MS = 10 * 60 * 1000;
const GAZ_SOLDE = { wei: null, t: 0 };
async function gazEtat() {
  const x = x402();
  if (!x) return null;
  const E = require('ethers');
  let frais = false;
  if (GAZ_SOLDE.wei === null || Date.now() - GAZ_SOLDE.t >= GAZ_RELU_MS) {
    try { GAZ_SOLDE.wei = E.BigNumber.from(await x.soldeGaz()); GAZ_SOLDE.t = Date.now(); frais = true; }
    catch (err) { /* RPC muet : on garde la derniere lecture, s'il y en a une */ }
  }
  const mesures = [];
  try {
    for (const l of fs.readFileSync(x.journalFichier, 'utf8').split('\n')) {
      if (!l.trim()) continue;
      let j; try { j = JSON.parse(l); } catch (err) { continue; }
      if (Number(j.gasUsed) > 0) mesures.push(Number(j.gasUsed));
    }
  } catch (err) { /* pas encore de journal */ }
  const X = require('./x402');
  const gazParPaiement = mesures.length ? Math.round(mesures.reduce((a, b) => a + b, 0) / mesures.length) : X.GAZ_UNITES;
  const source = mesures.length ? 'measured' : 'estimated';
  let prix = null;
  try { prix = E.BigNumber.from(await x.gazPrix()); } catch (err) { prix = null; }
  const out = { soldeEth: GAZ_SOLDE.wei === null ? null : Number(E.utils.formatEther(GAZ_SOLDE.wei)), gazParPaiement, source, mesures: mesures.length,
    prixGazGwei: prix ? Number(E.utils.formatUnits(prix, 'gwei')) : null, paiementsRestants: null, seuil: GAZ_ALERTE_PAIEMENTS, alerte: false };
  if (GAZ_SOLDE.wei !== null && prix && !prix.isZero()) {
    out.paiementsRestants = GAZ_SOLDE.wei.div(prix.mul(gazParPaiement)).toNumber();
    out.alerte = out.paiementsRestants < GAZ_ALERTE_PAIEMENTS;
  }
  if (out.alerte && frais) {
    const phrase = 'gas wallet ' + x.porteGaz + ': ' + out.soldeEth + ' ETH left, about ' + out.paiementsRestants + ' settlements ('
      + gazParPaiement + ' gas each, ' + source + (mesures.length ? ' over ' + mesures.length + ' settlements' : '') + ') — below ' + GAZ_ALERTE_PAIEMENTS + '. Top it up.';
    console.warn('[x402] ' + phrase);
    const f = require('path').join(cfg.DATA_DIR, 'x402_alerte_gaz.json');
    let derniere = 0;
    try { derniere = Number(JSON.parse(fs.readFileSync(f, 'utf8')).t) || 0; } catch (err) { derniere = 0; }
    if (tg.enabled() && Date.now() - derniere >= 864e5) {
      tg.notify('<b>x402 gas alert</b>: ' + phrase);
      try { fs.writeFileSync(f, JSON.stringify({ t: Date.now(), paiementsRestants: out.paiementsRestants })); } catch (err) { /* rien */ }
    }
  }
  return out;
}
/* ---- x402 SUR MCP (contrat §C, 27 septembre 2026) ----
   Allume seulement Base allumee (les clients MCP qui paient en bande ne paient
   que sur Base : mcpc ne connait que Base et Base Sepolia) et X402_MCP != '0'.
   Sinon null : /mcp garde le comportement du lot #28 (cle, ou marche a suivre). */
const bazaarMcpDe = (o) => {
  const rech = !!chatActif('perplexity'), k = o + '|' + rech;
  if (!BAZAAR_MCP.has(k)) {
    const def = agenticMcp.outilsMcp(require('./agentic').definitions({ recherche: rech })).find((d) => d.name === o);
    BAZAAR_MCP.set(k, def ? require('./decouverte').bazaarMcp(o, def) : null);
  }
  return BAZAAR_MCP.get(k);
};
const x402Mcp = () => {
  const x = x402();
  if (!x) return null;
  const A = require('./agentic');
  return { actif: () => !!x402() && x402().baseActif() && process.env.X402_MCP !== '0', payable: (o) => agentic().x402Payable(o),
    entreeInvalide: A.entreeInvalideX402,
    /* L'indice de prix de tools/list : le prix Base (max(0,02 $ ; prix + 0,001 $)), seulement affiche. */
    prixBase: (o) => { if (!agentic().x402Payable(o)) return null; const u = A.prixX402Usd(o, o === 'generate_image' ? { prompt: '' } : undefined); return u > 0 ? Number(Math.max(require('./x402').MIN_USD, u + require('./x402').FRAIS_CDP_USD).toFixed(6)) : null; },
    paie: (q) => x402().paie(Object.assign({ bazaar: bazaarMcpDe(q.outil) }, q)) };
};
/* Les origines permises sur /mcp (un en-tete Origin present et hors liste → 403, spec MCP). */
const MCP_ORIGINES = String(process.env.AGENTIC_ORIGINES || 'https://swoleeswoge.dog,https://claude.ai').split(',').map((x) => x.trim()).filter(Boolean);
let clientComprendV = null;
let studioImagineV = null;    /* le bouton magique de SwoleMind, cree au premier appel (studio_imagine.js) */
const clientComprend = () => {
  if (!clientComprendV) { const A = require('@anthropic-ai/sdk'); const K = A.default || A; clientComprendV = new K({ apiKey: process.env.ANTHROPIC_API_KEY, maxRetries: 1, timeout: 30000 }); }
  return clientComprendV;
};
const economie = require('./economie');
const studioClaude = require('./studio_claude');
/* Le module des sessions JOUEUR, sous son propre nom : dans le gestionnaire
   HTTP, `session` désigne la session ADMIN (ligne `sessionValide`) et masque
   le module — `session.lire` y vaudrait null. */
const sessionJoueur = require('./session');
const studioMedia = require('./studio_media');   /* images et videos Grok Imagine, payees en $SWOGE */
const studioXai = require('./studio_xai');
const reprises = require('./reprises');
const studioOpenai = require('./studio_openai');
/* Les images gratuites, sans cle (Pollinations, SDXL chez OVH) : studio_gratuit.js, 18/10/2026. */
const studioGratuit = require('./studio_gratuit').cree();
const studioCompat = require('./studio_compat');   /* le chat ChatGPT et Grok (Chat Completions) */
const studioRecherche = require('./studio_recherche');   /* la recherche web pour GPT et Grok (Perplexity Search API) */
const studioVoix = require('./studio_voix');   /* le vocal du chat : transcription, repli serveur quand le navigateur ne sait pas */
/* L'onglet Voice du Studio (16/10/2026) : voix off et musique ElevenLabs (studio_son.js), payees au
   credit en dollars (reserve ordinaire, rendue a un echec), prix au bouton confirme ici, plafond du
   jour, fichiers 48 h a la seule session. Eteint sans ELEVENLABS_API_KEY. */
const studioSonMod = require('./studio_son');
const STUDIO_SON_JOURNAL = require('path').join(cfg.DATA_DIR, 'studio_son_journal.jsonl');
const studioSon = studioSonMod.cree({
  dossier: require('path').join(cfg.DATA_DIR, 'studio_son'),
  paie: studioSonMod.paieCredit(() => credits(), 'studio voice'),
  journal: (o) => { try { require('fs').appendFileSync(STUDIO_SON_JOURNAL, JSON.stringify(Object.assign({ t: Date.now() }, o)) + '\n'); } catch (e) { /* jamais bloquant */ } },
});
/* ---- LE VERROU BIOMÉTRIQUE DU PORTEFEUILLE (Face ID / passkey, 06/10) ----
 * WebAuthn verifie par wallet_passkey.js. C'est un verrou de CONFORT : il ne
 * garde JAMAIS les fonds (toute transaction passe par la signature du
 * portefeuille). Les cles enregistrees vivent par adresse, de facon durable. */
const walletPasskey = require('./wallet_passkey');
const PASSKEY_FICHIER = require('path').join(cfg.DATA_DIR, 'wallet_passkey.json');
const PASSKEYS = (() => { try { return new Map(Object.entries(JSON.parse(require('fs').readFileSync(PASSKEY_FICHIER, 'utf8')))); } catch (e) { return new Map(); } })();
function passkeySauve() {
  try { const fs = require('fs'); fs.mkdirSync(cfg.DATA_DIR, { recursive: true });
    const tmp = PASSKEY_FICHIER + '.' + process.pid + '.tmp'; const fd = fs.openSync(tmp, 'w');
    try { fs.writeSync(fd, JSON.stringify(Object.fromEntries(PASSKEYS))); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, PASSKEY_FICHIER); } catch (e) { /* jamais bloquant */ }
}
/* Les nonces de propriete : addr -> { nonce, exp }. L'inscription exige une
   SIGNATURE du portefeuille sur ce nonce, pour prouver qu'on controle l'adresse
   (une fois, a l'activation). Usage unique, 5 min. */
const PASSKEY_NONCES = new Map();
const PASSKEY_RP_ID = String(process.env.PASSKEY_RP_ID || 'swoleeswoge.dog').trim();
const PASSKEY_ORIGINES = String(process.env.PASSKEY_ORIGINES || 'https://swoleeswoge.dog').split(',').map((s) => s.trim()).filter(Boolean);
const passkeyMessage = (addr, nonce) => 'SWOGE Wallet — Face ID setup\naddress: ' + String(addr).toLowerCase() + '\nnonce: ' + nonce;
const chatActif = (f) => (f === 'anthropic' ? studioClaude.actif() : f === 'perplexity' ? studioRecherche.actif() : studioCompat.actif(f));   /* « ChatGPT Image » */
/* Series et pubs : les memes personnages et les memes voix a chaque scene (studio_production.js). */
const studioProductionMod = require('./studio_production');
const studioProduction = studioProductionMod.cree({ dossier: require('path').join(cfg.DATA_DIR, 'productions') });
/* L'essai de montage (xAI video edits) : un clip restyle, proprietaire seul,
   pour MESURER qualite, cout reel et attente avant toute chaine « refaire une
   video » (essai_montage.js). Le clip est servi a xAI par son nom le temps de
   l'essai, puis efface ; chaque essai fini laisse une ligne au journal. */
const essaiMontageMod = require('./essai_montage');
const essaiMontage = essaiMontageMod.cree({
  dossier: require('path').join(cfg.DATA_DIR, 'essai_montage'), fournisseur: studioXai,
  urlPublique: (nom) => MOI_URL + essaiMontageMod.VIDEO_PREFIXE + nom,
  journal: require('path').join(cfg.DATA_DIR, 'essai_montage.jsonl'),
});
/* Les planches de sprites iso (planches.js) : clips xAI epingles sur NOS poses,
   proprietaire seul, plafond dur PLANCHES_PLAFOND_USD verifie avant chaque appel,
   cout reel journalise, finition dans un processus a part (outils/planches/). */
const planches = require('./planches').cree({
  dossier: require('path').join(cfg.DATA_DIR, 'planches'), fournisseur: studioXai,
  journal: require('path').join(cfg.DATA_DIR, 'planches_essais.jsonl'), site: SITE_URL,
});
/* Les vignettes animees de studio.html (vignettes.js) : un clip lite 480p par carte,
   proprietaire seul, SON plafond (VIGNETTES_PLAFOND_USD, 1,25 $ au plus), son journal. */
const vignettes = require('./vignettes').cree({
  dossier: require('path').join(cfg.DATA_DIR, 'vignettes'), fournisseur: studioXai,
  journal: require('path').join(cfg.DATA_DIR, 'vignettes_essais.jsonl'), site: SITE_URL,
});
const studioFichiers = require('./studio_fichiers');   /* les images generees, rangees sur le volume */   /* une reponse retrouvee apres un rechargement de la page */   /* offre, brule, coffre : lus sur la chaine */
const perpMarches = require('./perp_marches');
require('./osint_connecteurs');   /* les connecteurs se declarent au chargement */
const predictServeur = require('./predict_serveur');   /* le releve papier partage de swoge_predict */
const predictPancake = require('./predict_pancake');   /* etage 1 : deviner les vrais rounds PancakeSwap, papier */
const predictPancakeReel = require('./predict_pancake_reel');   /* etage 2 : les VRAIS BNB, portefeuille dedie, gated */
const OSINT_PAR_MIN = Math.max(1, Number(process.env.OSINT_PAR_MIN || 5));
const OSINT_TTL = 10 * 60 * 1000;
const osintsVus = new Map();
const OSINTS = new Map();
function osintDebit(req) {
  const ip = qui(req);
  const now = Date.now();
  const e = osintsVus.get(ip);
  if (!e || now - e.t > 60000) { osintsVus.set(ip, { n: 1, t: now }); }
  else if (e.n >= OSINT_PAR_MIN) return false;
  else e.n++;
  if (osintsVus.size > 5000) for (const [k, v] of osintsVus) if (now - v.t > 60000) osintsVus.delete(k);
  return true;
}
/* Les routes du detecteur smart money (13/10/2026) : 30 lectures par minute et
   par IP. Elles ne lisent que la base locale ; la borne evite qu'une page en
   boucle fasse tourner sql.js pour rien. CHOISI (la page en fait 1 par minute). */
const SMART_PAR_MIN = 30;
const smartsVus = new Map();
function smartDebit(req) {
  const ip = qui(req);
  const now = Date.now();
  const e = smartsVus.get(ip);
  if (!e || now - e.t > 60000) smartsVus.set(ip, { n: 1, t: now });
  else if (e.n >= SMART_PAR_MIN) return false;
  else e.n++;
  if (smartsVus.size > 5000) for (const [k, v] of smartsVus) if (now - v.t > 60000) smartsVus.delete(k);
  return true;
}
/* Les offres de lancement V4 (03/10) : gratuites a preparer, mais chacune lit la liste des actions
   tokenisees — 20 par minute et par adresse IP. */
const offresVues = new Map();
function offreDebit(req) {
  const ip = qui(req), now = Date.now();
  const e = offresVues.get(ip);
  if (!e || now - e.t > 60000) offresVues.set(ip, { n: 1, t: now });
  else if (e.n >= 20) return false;
  else e.n++;
  if (offresVues.size > 5000) for (const [k, v] of offresVues) if (now - v.t > 60000) offresVues.delete(k);
  return true;
}
const scansVus = new Map();
function scanDebit(req) {
  const ip = qui(req);
  const now = Date.now();
  const e = scansVus.get(ip);
  if (!e || now - e.t > 60000) { scansVus.set(ip, { n: 1, t: now }); }
  else if (e.n >= SCAN_PAR_MIN) return false;
  else e.n++;
  /* Le tableau ne grandit pas sans fin : on oublie les fenetres passees. */
  if (scansVus.size > 5000) for (const [k, v] of scansVus) if (now - v.t > 60000) scansVus.delete(k);
  return true;
}

function rate(req, ok) {
  const ip = qui(req);
  if (ok) { essais.delete(ip); return; }
  const e = essais.get(ip);
  if (!e || Date.now() - e.t > ESSAIS_FENETRE) essais.set(ip, { n: 1, t: Date.now() });
  else { e.n++; if (e.n === ESSAIS_MAX) console.warn(`[secu] ${ip} bloque apres ${ESSAIS_MAX} cles admin refusees`); }
}

/* ==================================================================
 * LA SESSION ADMIN
 * ==================================================================
 *
 * On echange la cle CONTRE UN JETON, une fois, et c'est le jeton qui circule
 * ensuite — dans un cookie que le navigateur joint tout seul.
 *
 * Ce que ca change, concretement :
 *
 *   - la cle n'apparait plus dans aucune adresse, donc plus dans l'historique
 *     ni dans les journaux ;
 *   - `HttpOnly` : aucun script de la page ne peut lire le jeton. Une faille
 *     d'injection ne l'emporte plus ;
 *   - `SameSite=Strict` : le navigateur ne joint pas le cookie aux requetes
 *     venues d'un autre site. Un lien piege ne peut donc plus rien declencher ;
 *   - le jeton EXPIRE. La cle, elle, ne changeait jamais.
 *
 * Les sessions vivent en memoire. Un redemarrage les jette : il faut se
 * reconnecter, ce qui est le bon comportement — un jeton qui survivrait a un
 * redemarrage devrait etre persiste, donc sauvegarde, donc envoye sur Telegram
 * avec la sauvegarde quotidienne.
 */
const sessions = new Map();                 // jeton -> { t, acteur, csrf, ip }
const SESSION_MS = 12 * 3600000;            // douze heures

function purgeSessions() {
  const t = Date.now();
  for (const [k, s] of sessions) if (t - s.t > SESSION_MS) sessions.delete(k);
}

function ouvreSession(acteur, ip) {
  purgeSessions();
  const jeton = crypto.randomBytes(32).toString('hex');
  /* Un SECOND secret, different du jeton : le jeton est dans le cookie que le
     script ne peut pas lire, le csrf est dans la page que le script lit. Les
     deux doivent etre presentes pour ecrire, et un site tiers n'a ni l'un ni
     l'autre — il ne peut pas lire la page (meme origine) pour prendre le csrf. */
  const csrf = crypto.randomBytes(24).toString('hex');
  sessions.set(jeton, { t: Date.now(), acteur: acteur || 'admin', csrf, ip });
  return { jeton, csrf };
}

function sessionValide(jeton) {
  const s = sessions.get(jeton);
  if (!s) return null;
  if (Date.now() - s.t > SESSION_MS) { sessions.delete(jeton); return null; }
  return s;
}

/* Les cookies arrivent dans une seule chaine. On ne prend que le notre, et on
   ne fait confiance a rien : un nom qui contient le notre en prefixe ne doit
   pas passer pour lui. */
function cookieDe(req, nom) {
  const brut = req.headers.cookie;
  if (!brut) return '';
  for (const part of String(brut).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== nom) continue;
    return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}

/* `Secure` seulement en HTTPS : pose sur du HTTP en local, le navigateur
   refuse le cookie et la connexion echoue sans rien dire. Railway termine le
   TLS devant nous, donc c'est l'en-tete transmis qui fait foi. */
function surHttps(req) {
  const p = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  return p ? p === 'https' : !!req.socket.encrypted;
}

function poseCookie(res, req, jeton) {
  const bouts = ['swadm=' + encodeURIComponent(jeton), 'Path=/', 'HttpOnly',
                 'SameSite=Strict', 'Max-Age=' + Math.floor(SESSION_MS / 1000)];
  if (surHttps(req)) bouts.push('Secure');
  res.setHeader('set-cookie', bouts.join('; '));
}

function retireCookie(res, req) {
  const bouts = ['swadm=', 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
  if (surHttps(req)) bouts.push('Secure');
  res.setHeader('set-cookie', bouts.join('; '));
}

/* Lit un corps de requete borne. Sans plafond, un POST peut faire allouer
   autant de memoire que l'expediteur en envoie. */
function corps(req, maxOctets) {
  return new Promise((resolve, reject) => {
    const max = maxOctets || 64 * 1024;
    let n = 0; const bouts = [];
    req.on('data', (c) => {
      n += c.length;
      if (n > max) { reject(new Error('body too large')); req.destroy(); return; }
      bouts.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(bouts)));
    req.on('error', reject);
  });
}

/**
 * LE GARDE DES ECRITURES.
 *
 * Trois conditions, et chacune ferme une porte differente :
 *
 *   1. METHODE POST. `/credit`, `/repare` et `/burn` etaient des GET qui
 *      deplacaient de l'argent : une adresse collee dans un onglet, prechargee
 *      par le navigateur ou laissee dans un historique suffisait a crediter un
 *      joueur. Une methode ne protege de rien a elle seule, mais elle retire
 *      le geste de tout ce qui suit un lien.
 *   2. JETON ANTI-REJEU. Le csrf de la session, envoye en en-tete. Un site
 *      tiers ne peut pas le lire : il faudrait qu'il lise la page, ce que la
 *      politique d'origine lui interdit.
 *   3. MOTIF, pour les gestes qui deplacent de l'argent. La liste est dans
 *      adminlog.js, en un seul endroit.
 *
 * Renvoie `null` si tout va bien, ou une chaine d'erreur.
 */
/* Les parametres d'un geste d'ecriture arrivent maintenant dans le CORPS, pas
   dans l'adresse. Un corps ne va ni dans l'historique du navigateur ni dans les
   journaux d'acces ; `?montant=500000` y allait. On tolere encore la chaine de
   requete en repli pour ne pas casser un script existant — la methode POST et
   le jeton restent exiges de toute facon. */
async function donPost(req) {
  const o = {};
  for (const [k, v] of new URLSearchParams(req.url.split('?')[1] || '')) o[k] = v;
  if (req.method === 'POST') {
    try {
      const b = (await corps(req, 64 * 1024)).toString('utf8');
      if (b) Object.assign(o, JSON.parse(b));
    } catch (e) { /* corps absent ou illisible : la chaine de requete suffit */ }
  }
  return o;
}

function refusEcriture(res, raison) {
  res.writeHead(raison === 'this endpoint needs POST' ? 405 : 400,
                { 'content-type': 'application/json' });
  return res.end(JSON.stringify({ ok: false, error: raison }));
}

function gardeEcriture(req, session, action, motif) {
  if (req.method !== 'POST') return 'this endpoint needs POST';
  if (session) {
    const t = req.headers['x-admin-token'] || '';
    if (!t || !memeCle(t, session.csrf)) return 'stale page — reload the dashboard';
  }
  if (adminlog.motifRequis(action) && !String(motif || '').trim())
    return 'a reason is required for anything that moves money';
  return null;
}

/**
 * POURQUOI la cle n'est pas vue.
 *
 * « Posez ADMIN_KEY sur le serveur » est un message inutile quand on VIENT de
 * la poser : il ne distingue pas les trois causes reelles, et elles n'appellent
 * pas du tout la meme action.
 *
 *   1. la variable existe chez l'hebergeur mais le process a demarre AVANT
 *      qu'elle soit posee — il faut redeployer, pas re-saisir ;
 *   2. le NOM est approchant — « admin_key », « ADMIN KEY », un espace de fin
 *      colle au collage. Le process ne le trouvera jamais ;
 *   3. la valeur est vide ou n'est que des espaces.
 *
 * On ne rend AUCUNE valeur : seulement des noms qui, une fois normalises,
 * valent ADMINKEY, et l'heure de demarrage du process.
 */
/* Les noms de variables viennent de l'environnement. C'est l'operateur qui les
   pose, donc le risque est mince — mais on les recrache dans une page HTML, et
   « mince » n'est pas une raison de ne pas echapper. */
function ech(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function diagnosticCle() {
  const norme = (s) => String(s).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const proches = Object.keys(process.env).filter((k) => norme(k) === 'ADMINKEY' && k !== 'ADMIN_KEY');
  const brut = process.env.ADMIN_KEY;
  const minutes = Math.round(process.uptime() / 60);
  const d = { proches, minutes, demarre: new Date(Date.now() - process.uptime() * 1000).toISOString() };
  if (proches.length) {
    d.cause = 'name';
    d.message = 'This process sees a variable named ' + proches.map((k) => JSON.stringify(k)).join(', ') +
      ' but none named exactly ADMIN_KEY. The name must match exactly — check for a lowercase letter, ' +
      'a space, or a trailing character pasted with it.';
  } else if (brut !== undefined) {
    d.cause = 'empty';
    d.message = 'ADMIN_KEY exists but is empty or only whitespace.';
  } else {
    d.cause = 'restart';
    d.message = 'This process has no ADMIN_KEY at all. It started ' + minutes + ' minute(s) ago, at ' +
      d.demarre + '. If you added the variable after that, the service has to be redeployed or ' +
      'restarted — environment variables are read once, when the process boots.';
  }
  return d;
}

/** La reponse a un acces refuse. Elle distingue les deux cas, parce qu'ils
 *  n'appellent pas la meme action : configurer une cle, ou en donner une. */
function refuse(req, res, html) {
  const type = html ? 'text/html' : 'application/json';
  if (!cfg.TG_BACKUP_CHAT_ID && !cfg.TG_CHAT_ID)
    console.warn('[secu] aucun canal Telegram : AUCUNE sauvegarde ne quitte cette machine.\n' +
                 '       state.json et son .bak sont sur le meme volume — si ce volume disparait,\n' +
                 '       tous les soldes disparaissent avec lui.');
  if (!cfg.ADMIN_KEY) {
    const d = diagnosticCle();
    console.warn('[secu] acces admin refuse — ' + d.cause + ' : ' + d.message);
    res.writeHead(503, { 'content-type': type });
    return res.end(html
      ? '<!doctype html><meta charset="utf-8"><title>Dashboard closed</title>' +
        '<style>body{margin:0;background:#070B14;color:#EAF2FF;font:15px/1.6 ui-monospace,Menlo,Consolas,monospace;' +
        'display:flex;min-height:100vh;align-items:center;justify-content:center;padding:24px}' +
        'main{max-width:620px}h3{color:#FFC53D;font-size:17px;margin:0 0 14px;letter-spacing:.5px}' +
        'p{color:#C3CEE2;margin:0 0 12px}b{color:#EAF2FF}code{background:#111726;border:1px solid #232C42;' +
        'padding:1px 6px;border-radius:4px;color:#FFD97A}small{color:#8494B4}</style>' +
        '<main><h3>503 — this dashboard is closed</h3>' +
        '<p>' + ech(d.message) + '</p>' +
        (d.cause === 'restart'
          ? '<p><b>On Railway:</b> add the variable, then <b>Deploy</b> (or restart the service). ' +
            'Saving a variable alone does not reach a process that is already running.</p>'
          : '') +
        '<p><small>Process started ' + ech(d.demarre) + ' · ' + d.minutes + ' min ago. ' +
        'No value is shown on this page, ever.</small></p></main>'
      : JSON.stringify({ error: 'ADMIN_KEY is not configured on the server', ...d }, null, 2));
  }
  rate(req, false);
  res.writeHead(401, { 'content-type': type });
  return res.end(html
    ? '<h3>401 — add ?key=YOUR_ADMIN_KEY</h3>'
    : JSON.stringify({ error: 'unauthorized' }));
}

/* ==================================================================
 * LA SAUVEGARDE HORS MACHINE
 *
 * state.json et son .bak vivent sur LE MEME volume : cela protege d'une
 * ecriture ratee, de rien d'autre. Si le volume disparait, tous les soldes
 * partent avec lui et il ne reste RIEN pour reconstruire. C'est le seul
 * risque encore ouvert capable de tuer le projet en une soiree.
 *
 * L'archive part donc chez un tiers — le canal Telegram prive du
 * proprietaire — horodatee, telechargeable depuis un telephone, et sans
 * aucune infrastructure a payer ni a maintenir.
 * ================================================================== */
/**
 * L'ARCHIVE : le fichier d'etat, plus les images de profil.
 *
 * Les images ne sont pas dans `state.json` — elles seraient reecrites toutes
 * les dix secondes pour rien. Mais une sauvegarde qui les oublie rend, le jour
 * de la restauration, des comptes complets avec des portraits casses. Elles
 * sont donc recollees ICI, au moment de partir, et nulle part ailleurs.
 *
 * On repart du FICHIER, pas de la memoire : ce qui s'en va est exactement ce
 * qui est sur le disque.
 */
function archiveComplete() {
  const zlib = require('zlib');
  const fsp = require('fs');
  persistComplet();
  const brut = fsp.readFileSync(store.FILE);
  const etat = JSON.parse(brut.toString('utf8'));
  const photos = avatars.exporte();
  if (photos.n) etat.avatars = photos.images;
  /* L'historique : « chaque manche, gardee a vie ». Il n'est pas dans
     `state.json` pour la meme raison que les images — mais une restauration
     qui rend l'argent devant un profil vide n'a rendu que la moitie. */
  const histoire = journal.exporte();
  if (histoire.n) etat.journal = histoire.lignes;
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(etat)), { level: 9 });
  return { gz, etat, photos, histoire, octetsEtat: brut.length };
}

async function sauvegarde(raison) {
  try {
    /* L'instantane COMPLET : `archiveComplete` ecrit l'etat du moment avant de
       le lire, et les fragments seuls le laisseraient vieux de cinq minutes. */
    const { gz, photos, histoire, octetsEtat } = archiveComplete();
    const bd = game.owedBreakdown();
    const du = bd.balances.add(bd.staked).add(bd.pending).add(bd.jackpot);
    const jour = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    /* Ce qu'on a laisse se DIT. Une sauvegarde qui tronque en silence se
       decouvre le jour de la restauration, c'est-a-dire trop tard. */
    const restees = (photos.laissees ? `\n⚠️ ${photos.laissees} image(s) laissee(s) — plafond atteint` : '') +
                    (histoire.laisses ? `\n⚠️ ${histoire.laisses} journal/journaux laisse(s) — plafond atteint` : '');
    const ok = await tg.sendDocument(gz, `swoge-etat-${jour}.json.gz`,
      `💾 <b>Sauvegarde</b> · ${raison}\n` +
      `${game.players.size} joueurs · ${fmtAmt(ethers.utils.formatUnits(du, cfg.DECIMALS))} $SWOGE dus\n` +
      `${photos.n} photo(s) · ${histoire.n} journal/journaux inclus\n` +
      `${(octetsEtat / 1024).toFixed(0)} Ko d etat → ${(gz.length / 1024).toFixed(0)} Ko compresses` +
      restees);
    console.log(`[backup] ${ok ? 'envoyee' : 'NON ENVOYEE'} (${(gz.length / 1024).toFixed(0)} Ko, ` +
                `${photos.n} photos, ${histoire.n} journaux, ${raison})`);
    return { ok, octets: gz.length, joueurs: game.players.size,
             photos: photos.n, journaux: histoire.n };
  } catch (e) {
    console.warn('[backup] echec :', e.message);
    return { ok: false, error: e.message };
  }
}

// ---- HTTP (health + tiny info) ----
const server = http.createServer(async (req, res) => {
 try {
  const path = req.url.split('?')[0];
  /* ---------------------------------------------- l'acces au tableau de bord
   *
   * ON ECHOUE FERME. Avant, une cle absente de la configuration ouvrait tout :
   * l'oubli d'une variable d'environnement — la faute la plus banale d'un
   * deploiement — publiait le solde de chaque joueur, son adresse, son total
   * depose, et laissait n'importe qui appeler /repare ou /burn. Un oubli ne
   * doit jamais elargir un acces.
   *
   * La cle se donne dans l'adresse ou dans l'en-tete `x-admin-key`. L'en-tete
   * est preferable : une cle dans l'adresse se retrouve dans l'historique du
   * navigateur et dans les journaux de tous les serveurs traverses.
   */
  /* ---- LA CLE NE VOYAGE PLUS DANS L'ADRESSE ----
   *
   * Elle etait lue dans `?key=`. Une cle dans l'adresse se retrouve dans
   * l'historique du navigateur, dans les journaux de l'hebergeur, dans ceux de
   * tous les intermediaires — et dans l'en-tete `Referer` envoye a chaque
   * ressource externe que la page charge. Ce n'est pas une hypothese : le
   * panneau chargeait ethers depuis un CDN, donc la cle partait chez un tiers
   * a chaque ouverture.
   *
   * Trois chemins la remplacent, dans cet ordre :
   *
   *   1. LE COOKIE de session. C'est celui du navigateur. `HttpOnly` — aucun
   *      script ne peut le lire, donc une faille d'injection ne l'emporte pas.
   *      `SameSite=Strict` — il n'est pas joint aux requetes venues d'un autre
   *      site, ce qui ferme la falsification de requete.
   *   2. L'EN-TETE `x-admin-key`. C'est celui des scripts et de curl. Un
   *      en-tete ne va ni dans l'historique ni dans le `Referer`.
   *   3. `?key=` UNIQUEMENT sur /admin, et seulement pour poser le cookie
   *      avant de rediriger vers une adresse propre. C'est le pont pour le
   *      marque-page existant, et il se ferme derriere lui : la cle quitte la
   *      barre d'adresse a la premiere seconde. Voir plus bas.
   */
  const enTete = req.headers['x-admin-key'] || '';
  const jeton = cookieDe(req, 'swadm');
  const session = jeton ? sessionValide(jeton) : null;
  const authed = !!cfg.ADMIN_KEY && !bloque(req)
              && (!!session || (!!enTete && memeCle(enTete, cfg.ADMIN_KEY)));
  /* Qui a agi, pour le journal. Une session nommee un jour ; « admin » en
     attendant, et « cle » quand le geste vient d'un script. */
  const acteur = session ? session.acteur : (authed ? 'cle' : 'anonyme');
  /* ------------------------------------------------------------- la sante
   *
   * Elle repondait `ok` a tout coup : elle ne disait donc qu'une chose, « un
   * processus ecoute ce port ». Or les pannes qui coutent de l'argent
   * laissent le processus vivant — les ecritures qui echouent, la veille de
   * chaine arretee. Un moniteur branche sur une page qui dit toujours oui ne
   * surveille rien.
   *
   * 503 quand quelque chose de grave se passe : c'est ce code que tous les
   * services de surveillance savent lire, et c'est lui qui fait sonner un
   * telephone. Publique par necessite — un moniteur ne sait pas
   * s'authentifier — donc aucun solde, aucune adresse : des durees et des
   * compteurs. */
  if (path === '/health') {
    const e = sante.etat();
    res.writeHead(e.ok ? 200 : 503, { 'content-type': 'application/json; charset=utf-8',
                                      'cache-control': 'no-store' });
    return res.end(JSON.stringify(e, null, 2));
  }
  /* ---- LE RELAIS JSON-RPC DE ROBINHOOD CHAIN (relais_rpc.js, 18/10/2026) ----
     Le navigateur refuse par moments les reponses du noeud officiel (en-tete
     CORS en double, « '*,*' » sur chaque eth_getLogs le 18/10) ; le launchpad
     repasse alors la meme lecture ici. Lecture seule, liste fermee, bornes et
     debit dans le module ; l'URL du noeud amont n'est jamais rendue. */
  if (path === '/rpc/rh') return relaisRh().sert(req, res, qui(req));
  if (path === '/rpc/rh/etat') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' });
    return res.end(JSON.stringify(relaisRh().etat()));
  }
  /* ========================= LA COLONIE D'AGENTS =========================
   *
   * « Faut que ça soit live tout le temps, ça tourne 24/24 même quand on est
   * pas sur la page, tout le monde voit la même chose. »
   *
   * Les trois demandes n'en font qu'une, et cette route est ce qui la tient.
   * Le moteur tourne dans ce processus (voir `ai_colonie.js`), il ecrit son
   * etat sur le disque, et il le SERT ici. La page n'est plus qu'une vue :
   * deux visiteurs lisent le meme fichier, donc voient la meme colonie, y
   * compris celui qui ouvre la page pour la premiere fois au milieu de la
   * nuit — alors que la version navigateur donnait a chacun SA tresorerie
   * dans SON stockage local, et s'arretait avec l'onglet.
   *
   * Publique et sans cle : elle ne rend que du papier. La colonie n'a aucun
   * chemin vers `state.json` — un defaut chez elle doit pouvoir couter zero
   * centime a qui que ce soit, et la seule facon d'en etre sur est qu'elle ne
   * puisse pas atteindre la caisse.
   *
   * `no-store` : la vue porte l'heure de la derniere lecture et la tresorerie
   * du moment. Un cache de soixante secondes montrerait a l'un ce que l'autre
   * a deja vu changer — c'est-a-dire, exactement, deux colonies differentes. */
  /* Une colonie de perpetuels par instrument. Sans symbole, la liste. */
  /* UNE colonie pour tous les perpetuels : une seule vue. Le chemin par
     symbole a existe le temps qu il y ait une colonie par marche ; il rend
     desormais la meme vue, pour qu un lien garde ne tombe pas dans le vide. */
  /* ---- LE JOURNAL BRUT, EN LECTURE (27 septembre 2026) ----
   * Un jour par requete, servi en flux, debit borne : tout est dans
   * `perp_journal.sert`, que son essai juge entier. AVANT le chemin generique
   * `/ai/perp/…`, qui rendrait sinon la vue a sa place. */
  if (path === '/ai/perp/journal') {
    const jour = new URLSearchParams(req.url.split('?')[1] || '').get('jour');
    return require('./perp_journal').sert(req, res, jour, qui(req));
  }
  if (path === '/ai/perp' || path.startsWith('/ai/perp/')) {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8',
                         'access-control-allow-origin': '*', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(aiPerp.vue()));
  }

  /* ==========================================================================
   * LE SCAN PUBLIC D UN JETON
   *
   * Personne ne cherche un casino. Tout le monde, avant d acheter, cherche la
   * meme chose : « celui-la, c est un piege ? ». C est la seule porte du site
   * par ou peut entrer quelqu un qui n a jamais entendu parler de SWOGE.
   *
   * Publique, sans cle, sans portefeuille — sinon elle ne sert a rien. Ce qui
   * la protege n est donc pas une cle mais son ETROITESSE : une adresse, rien
   * d autre, et un debit borne par adresse IP. Les lectures passent par les
   * memes caches que le tour de la colonie, donc un jeton deja vu ne coute
   * aucun appel.
   * ======================================================================== */
  /* ---- LA CARTE D UN SCAN, EN PNG ----
   * Le site est statique sur GitHub Pages et les robots de X ne lisent pas
   * le JavaScript : la carte dessinee dans la page ne sera jamais vue par
   * eux. Celle-ci est ecrite pixel par pixel, sans dependance — voir
   * `carte_png.js`, et `outils/police.js` pour la typographie.
   *
   * Gardee en memoire cinq minutes : un lien partage est demande une fois par
   * robot et par reseau, parfois quatre fois en dix secondes, et redessiner
   * quatre fois la meme image pour rien serait du travail pur. */
  if (path.startsWith('/scan/carte/')) {
    const adr = path.slice('/scan/carte/'.length).replace(/\.png$/i, '');
    res.setHeader('access-control-allow-origin', '*');
    if (!/^0x[0-9a-fA-F]{40}$/.test(adr)) { res.writeHead(400); return res.end(); }
    if (!scanDebit(req)) { res.writeHead(429); return res.end(); }
    const cle = adr.toLowerCase();
    const vu = CARTES.get(cle);
    if (vu && Date.now() - vu.t < 5 * 60000) {
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=300' });
      return res.end(vu.png);
    }
    try {
      const d = await aiColonie.scanJeton(adr);
      const png = carteScan.dessine(d);
      CARTES.set(cle, { t: Date.now(), png });
      /* Le tableau ne grandit pas sans fin. */
      if (CARTES.size > 200) for (const [k, v] of CARTES) if (Date.now() - v.t > 5 * 60000) CARTES.delete(k);
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=300' });
      return res.end(png);
    } catch (e) {
      /* Un jeton inconnu n a pas de carte : on ne dessine pas une image qui
         dirait quelque chose de faux. */
      res.writeHead(404); return res.end();
    }
  }

  /* ---- LE LIEN QU ON PARTAGE ----
   * `/s/0x…` : une page minuscule, servie par le SERVEUR, dont les balises
   * `og:` parlent de CE jeton. C est la seule facon d avoir un apercu qui dit
   * quelque chose : le site est statique, et un robot qui ne lit pas le
   * JavaScript n y verra jamais que le titre generique.
   *
   * Un humain qui l ouvre est envoye sur la vraie page, avec son jeton. */
  /* ---- LE ROAST : SA CARTE ET SA PAGE DE PARTAGE (roast.js, 28/09/2026) ----
   * Redessines depuis le roast garde : aucun service rappele. `/rt/<id>` : les
   * balises og: montrent la carte ; un humain qui clique arrive sur SwogeAgentic. */
  if (path.startsWith('/roast/')) {
    const id = path.slice('/roast/'.length).replace(/\.png$/i, '');
    res.setHeader('access-control-allow-origin', '*');
    const cle = 'roast:' + id, vu = CARTES.get(cle);
    const png = (vu && vu.png) || roastTokens.carte(id);
    if (!png) { res.writeHead(404); return res.end(); }
    if (!vu) { CARTES.set(cle, { t: Date.now(), png }); if (CARTES.size > 200) for (const [k, v] of CARTES) if (Date.now() - v.t > 5 * 60000) CARTES.delete(k); }
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' });
    return res.end(png);
  }
  if (path.startsWith('/rt/')) {
    const r = roastTokens.lit(path.slice('/rt/'.length).replace(/\/$/, ''));
    const page = SITE_URL + '/swogeagentic.html';
    if (!r) { res.writeHead(302, { location: page }); return res.end(); }
    const ech = (x) => String(x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const titre = 'SWOGE roasts $' + String(r.symbol || 'TOKEN').replace(/[^\w$.-]/g, '').slice(0, 16);
    const img = MOI_URL + '/roast/' + r.id + '.png';
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=3600' });
    return res.end('<!doctype html><html lang="en"><meta charset="utf-8">'
      + '<title>' + ech(titre) + '</title>'
      + '<meta name="description" content="' + ech(r.roast) + '">'
      + '<meta property="og:type" content="website">'
      + '<meta property="og:site_name" content="SWOGE AI">'
      + '<meta property="og:title" content="' + ech(titre) + '">'
      + '<meta property="og:description" content="' + ech(r.roast) + '">'
      + '<meta property="og:url" content="' + ech(MOI_URL + '/rt/' + r.id) + '">'
      + '<meta property="og:image" content="' + ech(img) + '">'
      + '<meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">'
      + '<meta name="twitter:card" content="summary_large_image">'
      + '<meta name="twitter:site" content="@SwoleDogeSwoge">'
      + '<meta name="twitter:title" content="' + ech(titre) + '">'
      + '<meta name="twitter:description" content="' + ech(r.roast) + '">'
      + '<meta name="twitter:image" content="' + ech(img) + '">'
      + '<meta http-equiv="refresh" content="0; url=' + ech(page) + '">'
      + '<body style="font:16px/1.6 system-ui,sans-serif;padding:24px"><p>' + ech(r.roast) + '</p>'
      + '<a href="' + ech(page) + '">Hire SWOGE AI agents</a></body></html>');
  }

  if (path.startsWith('/s/')) {
    const adr = path.slice('/s/'.length).replace(/\/$/, '');
    if (!/^0x[0-9a-fA-F]{40}$/.test(adr)) {
      res.writeHead(302, { location: SITE_URL + '/swoge_scan.html' });
      return res.end();
    }
    let d = null;
    try { d = await aiColonie.scanJeton(adr); } catch (e) { d = null; }
    const j = (d && d.jeton) || {};
    const sym = String(j.sym || 'token').replace(/[^\w$.-]/g, '').slice(0, 16);
    /* Le titre et la description portent la MESURE : c est ce qu on lit dans
       un apercu, bien avant de cliquer. Et jamais un verdict. */
    /* La premiere case EN ANGLAIS et sans doublon (carte_scan.casesEnAnglais) :
       l apercu montrait la cle brute, « code : sans emission : +16.9% ». */
    const c0 = d ? carteScan.casesEnAnglais(d.cases)[0] : null;
    const tete = c0
      ? c0.label + ' — ' + (c0.moyenne > 0 ? '+' : '') + c0.moyenne + '% over ' + c0.n + ' observations'
      : 'No cell measured enough on this one yet';
    const desc = (d && d.faits && d.faits.length ? d.faits.map((f) => f.quoi).join(' · ') + ' — ' : '')
      + tete + '. Never a buy signal.';
    const ech = (x) => String(x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const page = SITE_URL + '/swoge_scan.html?t=' + adr.toLowerCase();
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300' });
    return res.end('<!doctype html><html lang="en"><meta charset="utf-8">'
      + '<title>' + ech('$' + sym) + ' — is this token a scam? · SWOGE Scan</title>'
      + '<link rel="canonical" href="' + ech(page) + '">'
      + '<meta name="description" content="' + ech(desc) + '">'
      + '<meta property="og:type" content="website">'
      + '<meta property="og:site_name" content="SWOGE Scan">'
      + '<meta property="og:title" content="' + ech('$' + sym + ' — is this token a scam?') + '">'
      + '<meta property="og:description" content="' + ech(desc) + '">'
      + '<meta property="og:url" content="' + ech(page) + '">'
      + '<meta property="og:image" content="' + ech(MOI_URL + '/scan/carte/' + adr.toLowerCase() + '.png') + '">'
      + '<meta property="og:image:width" content="' + carteScan.L + '">'
      + '<meta property="og:image:height" content="' + carteScan.H + '">'
      + '<meta name="twitter:card" content="summary_large_image">'
      + '<meta name="twitter:site" content="@SwoleDogeSwoge">'
      + '<meta name="twitter:title" content="' + ech('$' + sym + ' — is this token a scam?') + '">'
      + '<meta name="twitter:description" content="' + ech(desc) + '">'
      + '<meta name="twitter:image" content="' + ech(MOI_URL + '/scan/carte/' + adr.toLowerCase() + '.png') + '">'
      + '<meta http-equiv="refresh" content="0; url=' + ech(page) + '">'
      + '<body style="font:16px/1.6 system-ui,sans-serif;padding:24px">'
      + '<a href="' + ech(page) + '">' + ech('$' + sym) + ' on SWOGE Scan</a></body></html>');
  }

  if (path === '/scan' || path.startsWith('/scan/')) {
    const adr = path === '/scan'
      ? String(new URLSearchParams(req.url.split('?')[1] || '').get('adr') || '').trim()
      : path.slice('/scan/'.length);
    res.setHeader('access-control-allow-origin', '*');
    /* ---- LA FORME D ABORD, LE DEBIT ENSUITE ----
     * Une adresse mal formee ne touche aucun service : la refuser ne coute
     * rien, donc elle ne doit pas consommer le quota. Sinon deux fautes de
     * frappe suffisent a bloquer quelqu un qui n a encore rien demande. */
    if (!/^0x[0-9a-fA-F]{40}$/.test(adr)) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ erreur: 'paste a 0x… token address' }));
    }
    if (!scanDebit(req)) {
      res.writeHead(429, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ erreur: 'too many scans, wait a minute' }));
    }
    try {
      const r = await aiColonie.scanJeton(adr);
      /* Les actions tokenisees (actions_rh.js, 28/09) : ce jeton copie-t-il une action officielle ?
         La liste de Robinhood en cache ; 4 s au plus, sinon le scan part sans (null = non lu). */
      if (r && r.jeton) {
        const id = await Promise.race([actionsRh().identite(adr, r.jeton.sym, r.jeton.nom).catch(() => null), new Promise((ok) => setTimeout(() => ok(undefined), 4000))]);
        r.action = id === undefined ? null : id ? Object.assign({ statut: id.officielle ? 'official' : 'not_the_stock_token' }, { symbole: id.symbole, adresse: id.adresse }) : { statut: 'none' };
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8',
                           /* Trente secondes : assez pour qu un partage ne
                              refasse pas le travail, assez court pour qu un
                              jeton de dix minutes ne soit pas servi perime. */
                           'cache-control': 'public, max-age=30' });
      /* Plus les liens (image de la carte, page de partage, page du site) et
         la phrase anglaise de chaque case — voir carte_scan.avecLiens. */
      return res.end(JSON.stringify(carteScan.avecLiens(r, { api: MOI_URL, site: SITE_URL })));
    } catch (e) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ erreur: String(e.message || e).slice(0, 160) }));
    }
  }

  /* ==================== PERP — DECOUVERTE DES MARCHES ====================
   * La couche « Market Discovery + Cache » : le serveur decouvre les marches
   * des exchanges QU IL PEUT JOINDRE (Hyperliquid, OKX), les normalise a la
   * forme unique, et les met en cache. Le frontend lit ca une fois, puis
   * ouvre les WebSocket LUI-MEME pour le temps reel. La reponse dit l etat
   * REEL de chaque exchange — jamais « live » si ce n est pas vrai. */
  if (path === '/marches/perp') {
    try {
      const v = await perpMarches.decouvre();
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8',
                           'access-control-allow-origin': '*', 'cache-control': 'public, max-age=60' });
      return res.end(JSON.stringify(v));
    } catch (e) {
      res.writeHead(502, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ erreur: String(e.message || e).slice(0, 160) }));
    }
  }

  /* ==================== SWOGE STUDIO ====================
   * Generer des images et des videos, payer en \$SWOGE. RIEN ne genere
   * encore — les cles ne sont pas la, le paiement n est pas cable — et la
   * route le DIT plutot que de promettre. Ce qui existe des maintenant : le
   * catalogue des modeles et leurs prix, que la page LIT pour se peindre.
   * Ajouter un modele plus tard ne touchera pas la page. */
  if (path === '/studio/catalogue') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8',
                         'access-control-allow-origin': '*', 'cache-control': 'public, max-age=60' });
    return res.end(JSON.stringify({
      /* L etat, franc : ouvert seulement quand une cle ET l adresse de
         paiement sont posees. Tant que non, la page montre « en preparation ». */
      ouvert: studio.ouvert(),
      note: studio.ouvert() ? null
        : 'Studio is in preparation: provider keys and the $SWOGE payment address are not set yet.',
      jeton: config.SWOGE_TOKEN,
      confirmations: studio.CONFIRMATIONS_MIN,
      /* Les moyens de paiement : $SWOGE ou ETH. Le prix est ancre en USD et
         converti dans la monnaie choisie au moment du devis. */
      moyens: Object.values(studio.MOYENS).map((m) => ({ id: m.id, nom: m.nom, genre: m.genre,
        chaine: m.chaine, cours: studio.coursMoyen(m.id) })),
      modeles: studio.catalogue(),
    }));
  }

  /* ==================== SWOGE AI CHAT ====================
   * Le chat façon ChatGPT / Claude / Perplexity, payé à la requête sur le
   * solde de jeu. Toute la logique d'argent est dans `studio_chat.js`
   * (réserver le pire cas, facturer le réel, rendre le reste) ; cette route
   * ne fait qu'authentifier et transporter.
   *
   * L'AUTH : le jeton de session que la page garde après la signature du
   * wallet (`localStorage.swogeSession`), envoyé en `Authorization: Bearer`.
   * `sessionJoueur.lire` rend l'adresse signée par le serveur — c'est la SEULE
   * adresse débitée, jamais une adresse lue dans le corps. Un site tiers ne
   * peut pas poser cet en-tête : pas de requête forgée par un lien.
   *
   * LA RÉPONSE : un flux SSE (`texte`, `etape`, puis `fin` ou `erreur`) —
   * le joueur voit la réponse s'écrire, et le solde réglé arrive avec `fin`. */
  /* ==================== SWOGEAGENTIC POUR LES AUTRES AGENTS ====================
   * Voir agentic.js (outils payes a l'appel, devis), agentic_cles.js (cles
   * d'API attachees au portefeuille, plafond par jour) et agentic_mcp.js
   * (serveur MCP). Les cles se creent et se revoquent par la SESSION signee
   * de la page ; une cle ne peut que lire et payer, dans son plafond. */
  /* L'icone du serveur : c'est celle du site. Avant (audit du 26 septembre
     2026), /favicon.ico tombait sur la reponse par defaut — le JSON du jeu —
     et les annuaires qui affichent l'icone d'un service n'en trouvaient pas. */
  if (path === '/favicon.ico') {
    res.writeHead(301, { location: SITE_URL + '/favicon.ico', 'cache-control': 'public, max-age=86400' });
    return res.end();
  }
  if (path === '/mcp' || path.startsWith('/mcp/k/')) {
    const hdr = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim() || String(req.headers['x-api-key'] || '').trim();
    const cleTexte = path.startsWith('/mcp/k/') ? decodeURIComponent(path.slice('/mcp/k/'.length)) : hdr;
    let texte = '';
    if (req.method === 'POST') {
      try { texte = (await corps(req, 64 * 1024)).toString('utf8'); } catch (e) { res.writeHead(413); return res.end(); }
    }
    let r;
    /* Sans cle : tools/list et les devis sont servis ; un appel recoit la marche a suivre. Une cle
       envoyee mais inconnue ou revoquee reste refusee. `qui` : l'empreinte salee de l'IP (compteurs). */
    try { r = await agenticMcp.traite({ methode: req.method, entetes: req.headers, corps: texte, cle: cleTexte ? agenticCles.resout(cleTexte) : null, clePresentee: !!cleTexte,
      qui: compteurs.ip(qui(req)), client: require('./famille_client').famille(req.headers['user-agent']), origines: MCP_ORIGINES }, { agentic: agentic(), actifs: () => ({ recherche: chatActif('perplexity') }), api: MOI_URL, x402: x402Mcp(), extras: mcpExtras() }); }
    catch (e) { console.error('[mcp] ' + (e && e.stack || e)); r = { status: 500, entetes: { 'content-type': 'application/json' }, corps: JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } }) }; }
    res.writeHead(r.status, Object.assign({ 'cache-control': 'no-store' }, r.entetes));
    return res.end(r.corps);
  }
  /* ---- SE FAIRE TROUVER : OpenAPI, manifeste x402, fiche du registre MCP (decouverte.js) ---- */
  /* La cle publique des passeports (passeport.js, 29/09) : n'importe qui verifie un passeport sans nous. */
  if (path === '/.well-known/swoge-passport.json') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=3600' });
    return res.end(JSON.stringify(passeports().clePublique(), null, 1));
  }
  if (path === '/openapi.json' || path === '/.well-known/x402' || path === '/.well-known/x402.json' || path === '/server.json') {
    const D = require('./decouverte');
    const envoieJ = (code, o) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=300' }); return res.end(JSON.stringify(o, null, 1)); };
    if (path === '/server.json') return envoieJ(200, D.ficheMcp({ nom: process.env.MCP_NOM || 'dog.swoleeswoge/swogeagentic', base: MOI_URL }));
    const x = x402() ? await x402Etat(false) : null;
    /* Le catalogue plutot que les seules definitions : le prix PAR CLE de chaque outil est dit a cote du prix x402.
       DECOUVERTE_EMAIL (facultatif) : l'adresse de contact publiee dans info.contact — aucune par defaut. */
    const cat = await agentic().catalogue();
    const email = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(String(process.env.DECOUVERTE_EMAIL || '')) ? process.env.DECOUVERTE_EMAIL : null;
    const c = { base: MOI_URL, outils: cat.outils, x402: x, cours: cat.coursUsd, email, icone: SITE_URL + '/img/site/icone-192.png',
      prixX402: await prixDecouverte(), preuves: preuvesX402(), page: SITE_URL + '/swogeagentic.html', docs: SITE_URL + '/swogeagentic_api.html',
      esim: boutiqueEsim().actif() ? { maxUsd: achats().etat().maxAchatUsd * boutiqueEsim().marge() } : null };
    if (path === '/openapi.json') return envoieJ(200, D.openapi(c));
    if (!x) return envoieJ(404, { ok: false, raison: 'x402 is not switched on on this server' });
    return envoieJ(200, D.manifeste(c));
  }
  /* L'API decrite aux agents, en direct depuis le catalogue (format llmstxt.org). */
  if (path === '/llms.txt') {
    const txt = require('./agentic').llmsTxt(Object.assign(await agentic().catalogue(), { x402: await x402Etat(false) }), { api: MOI_URL, site: SITE_URL, swoge: true,
      page: SITE_URL + '/swogeagentic.html', docs: SITE_URL + '/swogeagentic_api.html', esim: boutiqueEsim().actif() });
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=300' });
    return res.end(txt);
  }
  if (path === '/agentic/tools' || path === '/agentic/store' || path === '/agentic/x402' || path === '/agentic/solana/blockhash' || path.startsWith('/agentic/call/') || path === '/agentic/recus' || path === '/agentic/cles' || path.startsWith('/agentic/cles/')
      || path === '/agentic/pay' || path === '/agentic/audit' || path === '/agentic/passport' || path.startsWith('/agentic/passport/')) {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
                   'access-control-allow-headers': 'content-type, authorization, x-api-key, payment-signature, idempotency-key',
                   'access-control-expose-headers': 'payment-required, payment-response' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (path === '/agentic/tools') return json(200, Object.assign(await agentic().catalogue(), { x402: await x402Etat(false) }));
    /* L'AGENT STORE (store_agents.js, 29/09) : nos outils avec ce qui a ete MESURE (30 jours, agents
       exterieurs seulement), et le resume du catalogue sonde. 60 s en cache : public et gratuit. */
    if (path === '/agentic/store') {
      if (!STORE.v || Date.now() - STORE.t > 60000) {
        const xv = x402(), cpt = compteurs.publique(30);
        /* Le journal x402, relu avec la maison d'AUJOURD'HUI (preuves_x402.js, 29/09) : il donne
           les paiements verifiables ET l'usage x402 par outil — un compteur fige la part maison
           au moment du paiement, et comptait notre portefeuille d'inscription comme un client. */
        const P = require('./preuves_x402'), mz = new Set(adressesMaison());
        if (xv && xv.porteGaz) mz.add(xv.porteGaz.toLowerCase());
        const lignesX = xv && xv.journalFichier ? P.lisJournal(xv.journalFichier) : null;
        STORE.v = { ok: true, window: { from: cpt.depuis, to: cpt.jusqua },
          agents: require('./store_agents').fiches({ catalogue: await agentic().catalogue(), compteurs: cpt, x402Payable: (n) => !!xv && agentic().x402Payable(n),
            x402Journal: lignesX ? P.usageParOutil(lignesX, (a) => mz.has(a), Date.parse(cpt.depuis + 'T00:00:00Z')) : null,
            solana: (n) => !!(xv && xv.solanaActif && xv.solanaActif()) && !require('./x402').SOLANA_EXCLUS.includes(n),
            etiquettes: require('./decouverte').ETIQUETTES_OUTIL, api: MOI_URL, page: SITE_URL + '/swogeagentic.html' }),
          /* Juste apres un demarrage, le catalogue n'est pas encore relu : pas de resume plutot que « 0 service ». */
          catalogue: process.env.SONDES_SERVICES === '0' ? null : ((r) => (r && r.catalogue > 0 ? r : null))(sondes().resume()),
          /* Les paiements verifiables (preuves_x402.js, 29/09) : chaque paiement regle d'un agent
             exterieur, avec sa transaction ; la maison ecartee, le payeur tronque. */
          payments: lignesX ? P.preuves(lignesX, (a) => mz.has(a)) : null,
          note: 'Usage counts only outside agents over the window (our own tests excluded). An attempt without a result is a refused payment, a failed settlement or a tool failure. No rate under ' + require('./store_agents').TENTATIVES_ASSEZ + ' attempts.' };
        STORE.t = Date.now();
      }
      return json(200, STORE.v);
    }
    /* `jours` : les compteurs durables des 30 derniers jours (compteurs.js) — des nombres, jamais une identite ni une empreinte. */
    if (path === '/agentic/x402') return json(200, Object.assign({ ok: true }, await x402Etat(true), { jours: compteurs.publique(30) }));
    /* Le blockhash recent pour payer sur Solana sans noeud (x402.js, blockhashSolana). */
    if (path === '/agentic/solana/blockhash') {
      const xv = x402();
      const r = xv && xv.blockhashSolana ? await xv.blockhashSolana() : { ok: false, code: 503, raison: 'Solana payments are not set up on this server' };
      return r.ok ? json(200, r) : json(r.code || 502, { ok: false, raison: r.raison });
    }
    const porteur = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const cleTexte = porteur.startsWith(require('./agentic_cles').PREFIXE) ? porteur : String(req.headers['x-api-key'] || '').trim();
    const cle = cleTexte ? agenticCles.resout(cleTexte) : null;
    /* La session signee de la page — jamais une cle : une cle ne gere pas les cles. */
    const session = !cleTexte && porteur ? sessionJoueur.lire(game.sessionSecret, porteur) : null;
    try {
      if (path.startsWith('/agentic/call/')) {
        if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
        let q;
        try { q = JSON.parse((await corps(req, 64 * 1024)).toString('utf8') || '{}'); } catch (e) { return json(400, { ok: false, raison: 'unreadable request' }); }
        const outil = decodeURIComponent(path.slice('/agentic/call/'.length));
        const devis = q.quote === true || new URLSearchParams(req.url.split('?')[1] || '').get('quote') === '1';
        /* L'empreinte salee de l'IP : compter les demandeurs distincts et borner les devis sans cle — jamais l'IP. */
        const quiIp = compteurs.ip(qui(req));
        /* Sans cle, x402 allume, outil a prix fixe : payer a l'appel. L'entree
           est refusee AVANT le 402 — on ne fait pas signer pour une erreur. */
        if (!cleTexte && !devis && x402() && agentic().x402Payable(outil)) {
          /* Une vraie demande aux arguments invalides : 400 avant le 402 (on ne fait
             pas signer pour une erreur). Une SONDE (aucun argument, aucun paiement) :
             le 402 d'abord — la spec de decouverte (AgentCash, x402scan) l'exige. */
          const sonde = !req.headers['payment-signature'] && (!q.arguments || !Object.keys(q.arguments).length);
          /* entreeInvalideX402 : les memes refus, plus les bornes d'ask_agent vendu a prix fixe. */
          const inv = sonde ? null : require('./agentic').entreeInvalideX402(outil, q.arguments || {});
          if (inv) return json(400, { ok: false, raison: inv });
          const x = await x402().traite({ outil, url: MOI_URL + path, entete: req.headers['payment-signature'], args: q.arguments || {},
            canal: 'rest', qui: quiIp, sonde, client: require('./famille_client').famille(req.headers['user-agent']),
            sert: (payeur) => agentic().sertSansFacture({ outil, args: q.arguments || {}, payeur }) });
          res.writeHead(x.status, Object.assign({ 'cache-control': 'no-store' }, cors, x.entetes));
          return res.end(x.corps);
        }
        /* Sans cle : un devis est servi (gratuit, borne par IP), un appel recoit 401 et la marche a suivre.
           Une cle envoyee mais inconnue ou revoquee : 401, devis compris. */
        const r = await agentic().appelle({ cle, clePresentee: !!cleTexte, outil, args: q.arguments || {}, devis, canal: 'rest', qui: quiIp, client: require('./famille_client').famille(req.headers['user-agent']) });
        return json(r.ok ? 200 : (r.code || 500), r);
      }
      /* ---- LA PASSERELLE DE DEPENSE (passerelle.js, 28/09 au soir) : un agent paie un service x402
         avec SA cle, dans les limites que le proprietaire a mises a cette cle. Jamais avec une session :
         c'est la cle qui porte la permission, le plafond par appel et les sites autorises. */
      if (path === '/agentic/pay') {
        if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
        if (!cle) return json(401, { ok: false, raison: cleTexte ? 'this API key is unknown or revoked' : 'send your API key (Authorization: Bearer swg_...): payments are made for the key owner, within the limits they set' });
        if (!embauche().actif()) return json(503, { ok: false, raison: 'paying other services is not switched on right now' });
        let q;
        try { q = JSON.parse((await corps(req, 16 * 1024)).toString('utf8') || '{}'); } catch (e) { return json(400, { ok: false, raison: 'unreadable request' }); }
        const r = await passerelle().paie(cle, q, req.headers['idempotency-key']);
        return json(r.code, r.corps);
      }
      if (path === '/agentic/audit') {
        const addr = cle ? cle.addr : session;
        if (!addr) return json(401, { ok: false, raison: 'sign in with your wallet, or send your API key' });
        return json(200, passerelle().audit(addr, cle ? cle.id : null, 100));
      }
      /* ---- L'AGENT PASSPORT (passeport.js, 29/09) ----
         GET /agentic/passport : la CLE lit son passeport signe (a presenter a un autre agent).
         GET /agentic/passport/<id> : le proprietaire (sa session), ou tout le monde s'il l'a publie ;
         sinon la meme reponse qu'un identifiant inconnu (rien a deviner). POST .../verify : verifier. */
      if (path === '/agentic/passport/verify') {
        if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
        let q;
        try { q = JSON.parse((await corps(req, 32 * 1024)).toString('utf8') || '{}'); } catch (e) { return json(400, { ok: false, raison: 'unreadable request' }); }
        return json(200, passeports().verifie(q));
      }
      if (path === '/agentic/passport') {
        if (!cle) return json(401, { ok: false, raison: cleTexte ? 'this API key is unknown or revoked' : 'send your API key (Authorization: Bearer swg_...) to read its passport' });
        return json(200, Object.assign({ ok: true }, passeports().signe(passeports().passeport(cle.id))));
      }
      if (path.startsWith('/agentic/passport/')) {
        const id = decodeURIComponent(path.slice('/agentic/passport/'.length));
        const x = agenticCles.parId(id);
        const moi = x && ((session && x.c.addr === session) || (cle && cle.id === id));
        if (!x || !(moi || (x.c.passeportPublic && !x.c.revoquee))) return json(404, { ok: false, raison: 'no public passport with this id' });
        return json(200, Object.assign({ ok: true, owned: !!moi }, passeports().signe(passeports().passeport(id))));
      }
      if (path === '/agentic/recus') {
        const addr = cle ? cle.addr : session;
        if (!addr) return json(401, { ok: false, raison: 'sign in with your wallet, or send your API key' });
        return json(200, { ok: true, recus: agenticCles.recus(addr) });
      }
      if (!session) return json(401, { ok: false, raison: 'sign in with your wallet first (API keys cannot manage keys)' });
      if (path === '/agentic/cles' && req.method === 'GET') return json(200, { ok: true, cles: agenticCles.liste(session) });
      if (path === '/agentic/cles' && req.method === 'POST') {
        let q;
        try { q = JSON.parse((await corps(req, 4096)).toString('utf8') || '{}'); } catch (e) { return json(400, { ok: false, raison: 'unreadable request' }); }
        const r = agenticCles.nouvelle(session, q.nom, q.plafondSwoge, q.payeur === 'credit' ? { payeur: 'credit', plafondUsd: q.plafondUsd } : null);
        return json(r.ok ? 200 : r.code, r);
      }
      /* La permission de payer d'une cle : la SESSION du proprietaire seulement (une cle ne se l'accorde jamais). */
      if (/^\/agentic\/cles\/[0-9a-f]{12}\/paiements$/.test(path) && req.method === 'POST') {
        let q;
        try { q = JSON.parse((await corps(req, 4096)).toString('utf8') || '{}'); } catch (e) { return json(400, { ok: false, raison: 'unreadable request' }); }
        const r = agenticCles.fixePaiement(session, path.split('/')[3], q);
        return json(r.ok ? 200 : r.code, r);
      }
      /* Le payeur d'une cle (credit en dollars ou $SWOGE) et son plafond du jour : la SESSION seulement. */
      if (/^\/agentic\/cles\/[0-9a-f]{12}\/payeur$/.test(path) && req.method === 'POST') {
        let q;
        try { q = JSON.parse((await corps(req, 4096)).toString('utf8') || '{}'); } catch (e) { return json(400, { ok: false, raison: 'unreadable request' }); }
        const r = agenticCles.fixePayeur(session, path.split('/')[3], q);
        return json(r.ok ? 200 : r.code, r);
      }
      /* Publier ou retirer le passeport d'une cle : la SESSION du proprietaire seulement. */
      if (/^\/agentic\/cles\/[0-9a-f]{12}\/passeport$/.test(path) && req.method === 'POST') {
        let q;
        try { q = JSON.parse((await corps(req, 1024)).toString('utf8') || '{}'); } catch (e) { return json(400, { ok: false, raison: 'unreadable request' }); }
        const r = agenticCles.publie(session, path.split('/')[3], q.public === true);
        return json(r.ok ? 200 : r.code, r);
      }
      if (path.startsWith('/agentic/cles/') && req.method === 'DELETE') {
        const r = agenticCles.revoque(session, decodeURIComponent(path.slice('/agentic/cles/'.length)));
        return json(r.ok ? 200 : r.code, r);
      }
      return json(405, { ok: false, raison: 'method not allowed' });
    } catch (e) {
      console.error('[agentic] ' + (e && e.stack || e));
      return json(503, { ok: false, raison: 'SwogeAgentic API is unavailable right now — you were not charged' });
    }
  }

  /* ==================== SWOGEAGENTIC — UN AGENT AUX OUTILS DE SWOGE ====================
   * Une page a part (swogeagentic.html). Meme session, meme facturation que le
   * chat (studio_chat.repond : reserve du pire cas, cout reel, reste rendu),
   * avec le pire cas de l'agent (plusieurs appels). Claude seul : c'est le
   * fournisseur dont la boucle d'outils est ecrite et essayee ici. Les outils
   * ne font que LIRE — voir studio_agent.js. */
  /* ---- MES EMBAUCHES (embauche.js, 28/09/2026) : le budget du jour et l'historique du
     joueur de la SESSION, jamais d'une adresse passee en parametre. POST { plafondUsd } :
     le joueur fixe son propre plafond du jour (0 = coupe), borne par le serveur. ---- */
  if (path === '/studio/agent/embauches') {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'authorization, content-type' };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    const jeton = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const addr = jeton ? sessionJoueur.lire(game.sessionSecret, jeton) : null;
    res.writeHead(addr ? 200 : 401, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors));
    if (!addr) return res.end(JSON.stringify({ ok: false, raison: 'sign in with your wallet first' }));
    if (!embauche().actif()) return res.end(JSON.stringify({ ok: true, actif: false }));
    const P = embauche().pour(addr, factuEmbauche(addr));
    if (req.method === 'POST') {
      let q;
      try { q = JSON.parse((await corps(req, 4096)).toString('utf8') || '{}'); } catch (e) { q = null; }
      const f = q ? P.fixe(q.plafondUsd) : { ok: false, raison: 'unreadable request' };
      if (!f.ok) return res.end(JSON.stringify(f));
    }
    return res.end(JSON.stringify({ ok: true, actif: true, budget: P.budget(), liste: P.historique(20) }));
  }
  /* ---- MES eSIM (achats.js, 28/09/2026) : GET la liste ; POST { action: 'confirme' | 'livre', id }.
     Toujours le joueur de la SESSION : l'agent propose, seule cette route paie. ---- */
  /* ==================== LA BOUTIQUE eSIM SANS COMPTE ====================
   * GET /esim/plans?country=&min_gb=&min_days=&max_usd= : les forfaits, au prix de la boutique (rien n'est paye).
   * POST /esim/buy {plan} : x402 — le 402, puis PAYMENT-SIGNATURE ; l'eSIM est achetee AVANT le reglement.
   * GET /esim/order/<lien> : le code d'activation, pour qui tient le lien secret rendu avec l'achat. */
  /* Le catalogue x402 note par nos mesures (sonde_services.js) : public, gratuit, borne par IP. */
  if (path === '/agentic/services') {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    const ip = compteurs.ip(qui(req)), t = Date.now(), l = (RECHERCHES_SERVICES.get(ip) || []).filter((x) => t - x < 10 * 60e3);
    if (l.length >= 30) return json(429, { ok: false, raison: 'too many searches - try again in a few minutes' });
    l.push(t); RECHERCHES_SERVICES.set(ip, l);
    if (RECHERCHES_SERVICES.size > 5000) for (const [k, v] of RECHERCHES_SERVICES) if (!v.some((x) => t - x < 10 * 60e3)) RECHERCHES_SERVICES.delete(k);
    const qs = new URLSearchParams(req.url.split('?')[1] || '');
    try { return json(200, await sondes().recherche(qs.get('q'), qs.get('limit'))); }
    catch (e) { return json(503, { ok: false, raison: 'the x402 catalogue is unavailable right now' }); }
  }
  /* ---- LE CREDIT EN DOLLARS (credits.js) : GET /credit (solde, historique), POST /credit/topup {usd}
     paye en x402 (USDC Base ou Solana, ou $SWOGE sur Robinhood Chain). Toujours l'adresse de SESSION. */
  /* ---- /credit A DEUX PROPRIETAIRES (constate le 29/09, acces.test.js) ----
     Le credit en dollars (ci-dessous) a pris `/credit` le 29/09 au matin ; or `/credit` etait deja
     le robinet ADMIN (POST, x-admin-key : crediter un joueur, admin.js). Depuis, toute requete admin
     tombait ici et recevait 401 « sign in with your wallet » : le robinet etait injoignable (ferme,
     pas ouvert). Une requete qui porte une cle admin ou les parametres du robinet (joueur, key)
     va donc a la porte admin, qui la juge ; un joueur qui imite ces en-tetes n'y gagne qu'un refus. */
  const credAdmin = path === '/credit' && !!(req.headers['x-admin-key'] || /[?&](?:joueur|key)=/.test(req.url));
  if ((path === '/credit' || path === '/credit/topup') && !credAdmin) {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS',
                   'access-control-allow-headers': 'content-type, authorization, x-api-key, payment-signature', 'access-control-expose-headers': 'payment-required, payment-response' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    const jeton = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    /* La session du joueur, OU une cle d'API (swg_) : un agent lit le credit de son proprietaire et
       peut le recharger avec SON portefeuille (l'argent ne fait qu'entrer). Toujours l'adresse de la
       session ou celle de la cle — jamais une adresse du corps. */
    const cleT = jeton.startsWith(require('./agentic_cles').PREFIXE) ? jeton : String(req.headers['x-api-key'] || '').trim();
    const cleC = cleT ? agenticCles.resout(cleT) : null;
    const addr = cleT ? (cleC && cleC.addr) : (jeton ? sessionJoueur.lire(game.sessionSecret, jeton) : null);
    if (!addr) return json(401, { ok: false, raison: cleT ? 'this API key is unknown or revoked' : 'sign in with your wallet first, or send your API key' });
    if (path === '/credit') {
      const xv = x402();
      return json(200, { ok: true, balanceUsd: credits().soldeUsd(addr), history: credits().historique(addr, 20), limits: credits().LIMITES,
        networks: { base: !!(xv && xv.baseActif()), solana: !!(xv && xv.solanaActif && xv.solanaActif()) },
        note: 'Your dollar credit pays SwogeAgentic and SwoleMind answers at real cost, with no new signature. Top it up with USDC from your wallet. It is not withdrawable.' });
    }
    if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
    let q;
    try { q = JSON.parse((await corps(req, 4096)).toString('utf8') || '{}'); } catch (e) { q = null; }
    if (!q) return json(400, { ok: false, raison: 'unreadable request' });
    const x = await credits().recharge({ entete: req.headers['payment-signature'], usd: q.usd, addr, qui: compteurs.ip(qui(req)), client: require('./famille_client').famille(req.headers['user-agent']) });
    res.writeHead(x.status, Object.assign({ 'cache-control': 'no-store' }, cors, x.entetes));
    return res.end(x.corps);
  }
  /* ---- LE CREDIT RECHARGE EN SOL OU EN USDT (credit_depot.js) : GET /credit/deposit (provenances et
     commandes de la session), POST /credit/deposit {origin, amountUsd}, GET /credit/deposit/<id>.
     SESSION seulement (pas de cle swg_) : la commande credite l'adresse de la session, jamais une
     adresse du corps ; une commande d'une autre session repond 404. */
  if (path === '/credit/deposit' || /^\/credit\/deposit\/d[0-9a-f]{24}$/.test(path)) {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type, authorization' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    const jeton = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const addr = jeton ? sessionJoueur.lire(game.sessionSecret, jeton) : null;
    if (!addr) return json(401, { ok: false, raison: 'sign in with your wallet first' });
    const D = depot();
    if (path !== '/credit/deposit') {
      if (req.method !== 'GET') return json(405, { ok: false, raison: 'GET only' });
      const id = path.slice('/credit/deposit/'.length);
      D.presse(addr, id);
      const v = D.lit(addr, id);
      return v ? json(200, Object.assign({ ok: true, balanceUsd: credits().soldeUsd(addr) }, v)) : json(404, { ok: false, raison: 'no such deposit for this sign-in' });
    }
    if (req.method === 'GET') {
      return json(200, { ok: true, available: D.actif() && !D.enPanne(), origins: D.origines(), orders: D.liste(addr),
        note: 'Send SOL or USDT to a one-time address; it is converted to USDC and you are credited what actually arrives.' });
    }
    if (req.method !== 'POST') return json(405, { ok: false, raison: 'GET or POST only' });
    let q;
    try { q = JSON.parse((await corps(req, 2048)).toString('utf8') || '{}'); } catch (e) { q = null; }
    if (!q || typeof q !== 'object') return json(400, { ok: false, raison: 'unreadable request' });
    D.demarre();
    const r = await D.nouvelle(addr, q);
    return json(r.status, r.corps);
  }
  /* ---- LE DEPOT AUX PARIS EN SOL, USDT OU ETH (bet_depot.js, 17/10) : GET /bet/deposit
     (provenances, frais, commandes de la session), POST /bet/deposit {origin, amountUsd},
     GET /bet/deposit/<id>. Le meme jeton de session que /credit/deposit (swogebet.html le garde
     sous « swogeSession », comme le Studio) ; pas de cle swg_. Le solde credite est TOUJOURS
     celui de la session, jamais une adresse du corps ; la commande d'une autre session : 404. */
  if (path === '/bet/deposit' || /^\/bet\/deposit\/b[0-9a-f]{24}$/.test(path)) {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type, authorization' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    const jeton = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const addr = jeton ? sessionJoueur.lire(game.sessionSecret, jeton) : null;
    if (!addr) return json(401, { ok: false, raison: 'sign in with your wallet first' });
    const D = betDepot();
    if (path !== '/bet/deposit') {
      if (req.method !== 'GET') return json(405, { ok: false, raison: 'GET only' });
      const id = path.slice('/bet/deposit/'.length);
      D.presse(addr, id);
      const v = D.lit(addr, id);
      return v ? json(200, Object.assign({ ok: true, betBalance: game.betBalanceStr(addr) }, v)) : json(404, { ok: false, raison: 'no such deposit for this sign-in' });
    }
    if (req.method === 'GET') {
      const e = D.etat();
      return json(200, { ok: true, available: D.ouvert() && !D.enPanne() && !game.estMaison(addr), origins: D.origines(), orders: D.liste(addr),
        feeBps: e.fraisBps, feePercent: e.fraisBps == null ? null : e.fraisBps / 100,
        note: 'Send SOL, USDC, USDT or ETH to a one-time address; it is swapped to $SWOGEBET and you are credited what actually arrives, minus the deposit fee.' });
    }
    if (req.method !== 'POST') return json(405, { ok: false, raison: 'GET or POST only' });
    let q;
    try { q = JSON.parse((await corps(req, 2048)).toString('utf8') || '{}'); } catch (e) { q = null; }
    if (!q || typeof q !== 'object') return json(400, { ok: false, raison: 'unreadable request' });
    D.demarre();
    const r = await D.nouvelle(addr, q);
    return json(r.status, r.corps);
  }
  /* Les images de fond (publiques, immuables : une image faite n'est jamais refaite) et les pays vendus. */
  if (/^\/esim\/fond\/[1-9]\.jpg$/.test(path) && (req.method === 'GET' || req.method === 'HEAD')) {
    const b = fondsEsim.lis(path.slice('/esim/fond/'.length, -4));
    if (!b) { res.writeHead(404, { 'access-control-allow-origin': '*', 'cache-control': 'no-store' }); return res.end(); }
    res.writeHead(200, { 'content-type': b[0] === 0x89 ? 'image/png' : 'image/jpeg', 'content-length': b.length, 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=86400' });
    return res.end(req.method === 'HEAD' ? undefined : b);
  }
  if (path === '/esim/destinations') {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS' };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    const r = await boutiqueEsim().destinations();
    res.writeHead(r.ok ? 200 : 503, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': r.ok ? 'public, max-age=3600' : 'no-store' }, cors));
    return res.end(JSON.stringify(Object.assign(r, { backgrounds: fondsEsim.liste().map((n) => MOI_URL + '/esim/fond/' + n + '.jpg') })));
  }
  if (path === '/esim/plans' || path === '/esim/buy' || path.startsWith('/esim/order/')) {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS',
                   'access-control-allow-headers': 'content-type, payment-signature', 'access-control-expose-headers': 'payment-required, payment-response' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    const quiIp = compteurs.ip(qui(req));
    if (path === '/esim/plans') {
      const t = Date.now(), l = (RECHERCHES_ESIM.get(quiIp) || []).filter((x) => t - x < 10 * 60e3);
      if (l.length >= 20) return json(429, { ok: false, raison: 'too many searches - try again in a few minutes' });
      l.push(t); RECHERCHES_ESIM.set(quiIp, l);
      if (RECHERCHES_ESIM.size > 5000) for (const [k, v] of RECHERCHES_ESIM) if (!v.some((x) => t - x < 10 * 60e3)) RECHERCHES_ESIM.delete(k);
      const qs = new URLSearchParams(req.url.split('?')[1] || '');
      const r = await boutiqueEsim().plans({ country: qs.get('country'), min_gb: qs.get('min_gb'), min_days: qs.get('min_days'), max_usd: qs.get('max_usd') });
      return json(r.ok ? 200 : 400, r);
    }
    if (path === '/esim/buy') {
      if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
      let q;
      try { q = JSON.parse((await corps(req, 4096)).toString('utf8') || '{}'); } catch (e) { q = null; }
      if (!q) return json(400, { ok: false, raison: 'unreadable request' });
      const x = await boutiqueEsim().achete({ entete: req.headers['payment-signature'], plan: q.plan, qui: quiIp, client: require('./famille_client').famille(req.headers['user-agent']) });
      res.writeHead(x.status, Object.assign({ 'cache-control': 'no-store' }, cors, x.entetes));
      return res.end(x.corps);
    }
    const r = await boutiqueEsim().commande(decodeURIComponent(path.slice('/esim/order/'.length)));
    return json(r.ok ? 200 : (r.achat ? 202 : 404), r);
  }
  if (path === '/studio/agent/achats') {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'authorization, content-type' };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    const jeton = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const addr = jeton ? sessionJoueur.lire(game.sessionSecret, jeton) : null;
    res.writeHead(addr ? 200 : 401, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors));
    if (!addr) return res.end(JSON.stringify({ ok: false, raison: 'sign in with your wallet first' }));
    if (!achats().actif()) return res.end(JSON.stringify({ ok: true, actif: false }));
    let P = achats().pour(addr, factuEmbauche(addr, 'buy this eSIM'));
    if (req.method === 'POST') {
      let q;
      try { q = JSON.parse((await corps(req, 4096)).toString('utf8') || '{}'); } catch (e) { q = null; }
      /* Confirmer au credit en dollars : le joueur qui paie l'agent au credit y paie aussi l'eSIM. */
      if (q && q.payeur === 'credit') P = achats().pour(addr, credits().factu(addr, 'buy this eSIM'));
      const r = !q ? { ok: false, raison: 'unreadable request' } : q.action === 'confirme' ? await P.confirme(q.id) : q.action === 'livre' ? await P.livre(q.id) : { ok: false, raison: 'unknown action' };
      return res.end(JSON.stringify(Object.assign({}, r, { actif: true, budget: P.budget(), liste: P.liste(20) })));
    }
    return res.end(JSON.stringify({ ok: true, actif: true, budget: P.budget(), liste: P.liste(20) }));
  }
  /* ==================== LE NAVIGATEUR DE SWOGE AGENTS (navigateur_relais.js, 30/09) ====================
   * Le joueur navigue sur un Chromium d'un service a part ; ici, on lit SA session et on relaie.
   * L'analyse d'une capture passe par /studio/chat (vision, historique, credit) : rien a facturer ici. */
  if (path === '/navigateur/etat' || path === '/navigateur/geste' || path === '/navigateur/ferme' || path === '/navigateur/image' || path === '/navigateur/ticket' || path === '/navigateur/appris') {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type, authorization' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (path === '/navigateur/etat') return json(200, Object.assign({ ok: true, actif: navigateurRelais.actif() }, await navigateurRelais.sante(), { pilote: pilote.mesure() }));
    /* Ce que le pilote a appris d'une table (repères d'interface, publics) : lecture seule. */
    if (path === '/navigateur/appris') {
      const u = String((require('url').parse(req.url, true).query || {}).url || '');
      const cle = PILOTE_TABLES.cleDe(u);
      return json(200, { ok: true, cle: cle, notes: cle ? PILOTE_TABLES.notes(cle, 30) : [] });
    }
    if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
    const jeton = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const addr = jeton ? sessionJoueur.lire(game.sessionSecret, jeton) : null;
    if (!addr) return json(401, { ok: false, raison: 'sign in with your wallet first' });
    let q;
    try { q = JSON.parse((await corps(req, 8192)).toString('utf8') || '{}'); } catch (e) { return json(400, { ok: false, raison: 'unreadable request' }); }
    /* /image (02/10) : la derniere image de SA session, en longue attente — voir navigateur_serveur.js. */
    /* /ticket (02/10) : la liaison directe page → navigateur (navigateur_direct.js), pour l'adresse de SA session. */
    const r = path === '/navigateur/ticket' ? navigateurRelais.ticket(addr)
            : path === '/navigateur/ferme' ? await navigateurRelais.ferme(addr)
            : path === '/navigateur/image' ? await navigateurRelais.image(addr, q || {})
            : await navigateurRelais.geste(addr, q || {});
    return json(r.code, r.corps);
  }
  /* ==================== LE PILOTE DU NAVIGATEUR (navigateur_pilote.js, 02/10) ====================
   * Le joueur ecrit un but ; le modele qu'il choisit (Claude, ChatGPT ou Grok) voit l'ecran de SA
   * session et joue une action par etape. Chaque appel est facture comme une question du chat
   * (reserve, reel, reste rendu) ; le budget, les etapes et la duree sont bornes ICI. */
  if (path === '/navigateur/pilote' || path === '/navigateur/pilote/stop') {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type, authorization' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
    const jeton = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const addr = jeton ? sessionJoueur.lire(game.sessionSecret, jeton) : null;
    if (!addr) return json(401, { ok: false, raison: 'sign in with your wallet first' });
    let q;
    try { q = JSON.parse((await corps(req, 8192)).toString('utf8') || '{}'); } catch (e) { return json(400, { ok: false, raison: 'unreadable request' }); }
    if (path === '/navigateur/pilote/stop') return json(200, { ok: true, arrete: pilote.arrete(addr) });
    if (!navigateurRelais.actif()) return json(503, { ok: false, raison: 'The browser is not connected yet.' });
    /* BYOK (12/12) : une cle client permet un modele HORS catalogue, envoye tel
       quel au fournisseur de l'utilisateur. La cle ne quitte pas cette requete :
       ni stockee, ni loggee, ni renvoyee ; et aucune etape n'est debitee du solde. */
    const cleClient = (q.cleClient && String(q.cleClient).trim()) ? String(q.cleClient).trim() : null;
    let m = studioChat.modele(String(q.modele || ''));
    if (cleClient && !m) {
      const mid = String(q.modele || '').trim() || 'claude-opus-5';
      const fourn = /^(gpt|o\d|chatgpt|text-|dall|omni)/i.test(mid) ? 'openai' : 'anthropic';
      m = { id: mid, nom: mid, api: mid, fournisseur: fourn, entree: 0, sortie: 0, maxTokens: Pilote.SORTIE_JETONS, recherche: false, effort: false };
    }
    if (!m) return json(400, { ok: false, raison: 'pick a model for the autopilot' });
    if (!cleClient && !chatActif(m.fournisseur)) return json(503, { ok: false, raison: m.nom + ' is not switched on yet — pick another model.' });
    /* Le cours ETH/USD du moment (jamais lu sur le site du casino) : certains
       casinos montrent le solde en ETH alors qu'on joue en dollars — le modèle
       convertit avec ce taux. Une panne ne bloque pas le pilote. */
    try { const e = await miroir.litEthUsd(); if (e > 0) q.ethUsd = e; } catch (e) { /* pas de cours : le pilote marche sans */ }
    const v = pilote.verifie(addr, q);
    if (!v.ok) return json(v.code, v);
    const pay = payeurDe(addr, q.payeur, 'pilot:' + m.id);
    /* Gratuit pour les adresses de la liste (et le propriétaire) : les étapes
       passent « hors solde » — ni réserve, ni débit, ni porte « balance too low ». */
    const gratuit = piloteGratuit(addr);
    const mc = Object.assign({}, m, { maxTokens: Math.min(m.maxTokens, Pilote.SORTIE_JETONS) });
    const avecSysteme = (p) => Object.assign({}, p, { systeme: Pilote.SYSTEME });
    res.writeHead(200, Object.assign({ 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' }, cors));
    const envoie = (type, d) => { try { res.write('event: ' + type + '\ndata: ' + JSON.stringify(d) + '\n\n'); } catch (e) { /* client parti */ } };
    /* La page fermee, le pilote s'arrete : il ne joue jamais sans personne devant l'ecran. */
    res.on('close', () => pilote.arrete(addr));
    let r;
    try {
      r = await pilote.lance(addr, q, {
        emet: envoie,
        /* Avec une cle client, SWOGE ne facture rien : pire cas a 0, le budget ne borne plus
           (les limites d'etapes et de temps restent). Sans cle, tout comme avant. */
        pireCasUsd: (msgs) => cleClient ? 0 : studioChat.factureUsd(studioChat.pireCasUsd(mc, msgs, false)),
        appelle: (messages) => studioChat.repond({ addr, modele: m.id, messages, recherche: false, effort: m.effort ? 'low' : undefined,
          sortieMax: Pilote.SORTIE_JETONS, horsRythme: true, canal: 'pilot' }, {
          /* `horsSolde` se lit dans les DEPS (2e argument), comme x402/ask_agent. */
          cours: pay.cours, solde: pay.solde, actif: cleClient ? (() => true) : chatActif, horsSolde: (gratuit || !!cleClient) || undefined,
          /* BYOK : le modele est HORS catalogue, on le passe deja resolu — `repond`
             ne doit pas le rechercher par id (il echouerait sur « unknown model »). */
          modeleForce: cleClient ? mc : undefined,
          /* BYOK : la cle client va DIRECTEMENT au fournisseur de l'utilisateur, jamais stockee ni loggee. */
          fournisseur: (p) => (p.m.fournisseur === 'anthropic'
            ? studioClaude.repond(avecSysteme(p), cleClient ? { cleClient: cleClient } : undefined)
            : studioCompat.repond(cleClient ? Object.assign(avecSysteme(p), { cleClient: cleClient }) : avecSysteme(p))),
        }),
      });
    } catch (e) {
      console.error('[pilote] ' + (e && e.stack || e));
      r = { ok: false, raison: 'error', detail: 'server error' };
    }
    if (pay.credit) r = enCredit(r, addr);
    envoie(r.ok ? 'fin' : 'erreur', Object.assign({ modele: m.id }, r));
    return res.end();
  }
  if (path === '/studio/agent' || path === '/studio/agent/catalogue') {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS',
                   'access-control-allow-headers': 'content-type, authorization' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    const rech = chatActif('perplexity');
    if (path === '/studio/agent/catalogue') {
      const cours = await studioChat.coursSwoge();
      const enSwoge = (usd) => (cours > 0 ? Math.ceil(studioChat.factureUsd(usd) / cours) : null);
      /* « Typique » : trois appels, une recherche, une reponse moyenne. */
      const typique = (m) => (3 * 6000 * m.entree + 3 * 900 * m.sortie) / 1e6 + (rech ? 0.005 : 0);
      /* Le joueur connecte le plus equipe (embauche et eSIM allumees) : ses outils, et son pire cas sur ce qu'il relit. */
      const srcPage = Object.assign(srcAgent(), { joueur: true, embauche: embauche().actif() || null, achats: achats().actif() || null, lancements: lancementV4 });
      return json(200, {
        ouvert: chatActif('anthropic') && cours > 0, monnaie: '$SWOGE', coursUsd: cours || null, defaut: 'sonnet-5',
        note: !chatActif('anthropic') ? 'The AI provider key is not set on the server yet.' : !(cours > 0) ? 'The $SWOGE price is unavailable right now.' : null,
        etapesMax: studioAgent.ETAPES_MAX,
        outils: studioAgent.definitions(studioAgent.actifsDe(srcPage)).map((o) => ({ nom: o.name, description: o.description })),
        /* L'embauche (embauche.js) : la page ne dit « read-only » que si elle est eteinte. */
        embauche: embauche().actif() ? { actif: true, maxAppelUsd: embauche().etat().maxAppelUsd, jourUsd: embauche().etat().maxJoueurUsd, marge: 1.1 } : { actif: false },
        achats: achats().actif() ? { actif: true, maxAchatUsd: achats().etat().maxAchatUsd, jourUsd: achats().etat().maxJoueurUsd, marge: achats().etat().marge } : { actif: false },
        modeles: studioChat.MODELES.filter((m) => m.fournisseur === 'anthropic').map((m) => ({ id: m.id, nom: m.nom, note: m.note,
          typiqueSwoge: enSwoge(typique(m)), maxSwoge: enSwoge(studioAgent.pireCasUsd(m, [{ content: 'x'.repeat(2000) }], rech, studioAgent.jetonsDe(srcPage))),
          /* En dollars, pour le credit : la reserve d'une tache (pire cas), ce que la page fait signer quand le credit manque. */
          typiqueUsd: Math.ceil(studioChat.factureUsd(typique(m)) * 1e4) / 1e4,
          maxUsd: Math.ceil(studioChat.factureUsd(studioAgent.pireCasUsd(m, [{ content: 'x'.repeat(2000) }], rech, studioAgent.jetonsDe(srcPage))) * 1e4) / 1e4 })),
      });
    }
    if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
    const jeton = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const addr = jeton ? sessionJoueur.lire(game.sessionSecret, jeton) : null;
    if (!addr) return json(401, { ok: false, raison: 'sign in with your wallet first' });
    if (!chatActif('anthropic')) return json(503, { ok: false, raison: 'The AI provider key is not set on the server yet.' });
    let q;
    try { q = JSON.parse((await corps(req, 256 * 1024)).toString('utf8') || '{}'); }
    catch (e) { return json(400, { ok: false, raison: 'unreadable request' }); }
    const m = studioChat.modele(q.modele || 'sonnet-5');
    if (!m || m.fournisseur !== 'anthropic') return json(400, { ok: false, raison: 'SwogeAgentic runs on Claude models — pick Opus, Fable, Sonnet or Haiku.' });
    res.writeHead(200, Object.assign({ 'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' }, cors));
    const envoie = (type, d) => { try { res.write('event: ' + type + '\ndata: ' + JSON.stringify(d) + '\n\n'); } catch (e) { /* client parti */ } };
    const rid = reprises.ridOk(q.rid) ? q.rid : null;
    if (rid) reprises.note(addr, rid, { genre: 'chat', status: 'pending', texte: '' });
    const src = srcAgent();
    /* La page : les marches voisins (actions tokenisees, lancements Base) sont offerts au joueur. */
    src.joueur = true;
    /* L'onglet Browse (navigue.js, 30/09) : lire le web, et RIEN qui depense — une page piegee
       n'a ni embauche, ni eSIM, ni lancement a declencher (voir studio_agent, SYSTEME_NAVIGUE). */
    const navigueMode = q.mode === 'browse';
    if (navigueMode) { src.navigue = true; src.lisPage = (u) => navigue.lisPage(u); }
    /* L'embauche, liee a CE joueur : son adresse de session, jamais une adresse du message. */
    /* Un joueur qui a coupe ses embauches (plafond 0) : les outils ne sont meme pas offerts. */
    /* Qui paie : le credit en dollars (q.payeur 'credit') ou le $SWOGE du vault — les embauches de l'agent aussi. */
    const pay = payeurDe(addr, q.payeur, 'agent:' + (navigueMode ? 'browse:' : '') + m.id);
    if (!navigueMode) {
      if (embauche().actif()) { const P = embauche().pour(addr, pay.factu()); if (P.budget().jourUsd > 0) src.embauche = P; }
      /* L'eSIM : l'agent cherche et PROPOSE ; seule la route /studio/agent/achats (la page) paie. */
      if (achats().actif()) { const PA = achats().pour(addr, pay.factu('buy this eSIM')); src.achats = { forfaits: PA.forfaits, propose: PA.propose }; }
      /* Le lancement V4 : une carte seulement ; la page la fait signer par le portefeuille connecte du joueur. */
      src.lancements = lancementV4;
    }
    let r;
    try {
      r = await studioChat.repond({ addr, rid, modele: m.id, messages: q.messages, recherche: false }, {
        cours: pay.cours,
        solde: pay.solde,
        actif: chatActif,
        /* Ce que CETTE tache relit (outils et consigne du joueur), pas une constante : la facture est plafonnee a la reserve. */
        pireCas: (mm, msgs) => studioAgent.pireCasUsd(mm, msgs, rech, studioAgent.jetonsDe(src)),
        fournisseur: (p) => studioAgent.repond(p, { src }),
        surTexte: (t) => { if (rid) reprises.ajoute(addr, rid, t); envoie('texte', { t }); },
        surReflexion: () => envoie('etape', { quoi: 'reflexion' }),
        surOutil: (o) => envoie('outil', o),
        surResultat: (o) => envoie('resultat', o),
        /* Le cout reel de chaque appel au modele : la carte de mission le repartit (SwoleMind, 29/09). */
        surEtape: (o) => envoie('cout', o),
      });
    } catch (e) {
      console.error('[agent] ' + (e && e.stack || e));
      r = { ok: false, code: 500, raison: 'server error — you were not charged' };
    }
    if (pay.credit) r = enCredit(r, addr);
    if (rid) reprises.note(addr, rid, Object.assign({}, r, { genre: 'chat', status: r.ok ? 'done' : 'failed' }));
    envoie(r.ok ? 'fin' : 'erreur', r);
    return res.end();
  }

  /* ==================== SWOLEMIND — L'HISTORIQUE PAR PORTEFEUILLE ====================
   * GET /studio/histo?depuis=<ms serveur> : ce qui a change ; PUT /studio/histo/<id> :
   * une conversation ; DELETE /studio/histo/<id>?maj= : une pierre tombale.
   * L'adresse vient de la session signee, jamais du corps : chacun son historique.
   * Voir studio_histo.js (un fichier par adresse, jamais dans state.json). */
  if (path === '/studio/histo' || path.startsWith('/studio/histo/')) {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, PUT, DELETE, OPTIONS',
                   'access-control-allow-headers': 'content-type, authorization' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    const jeton = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const lue = jeton ? sessionJoueur.lire(game.sessionSecret, jeton) : null;
    const addr = lue ? String(lue).toLowerCase() : null;
    if (!addr) return json(401, { ok: false, raison: 'sign in with your wallet first' });
    const id = decodeURIComponent(path.slice('/studio/histo/'.length));
    const qs = new URLSearchParams(req.url.split('?')[1] || '');
    try {
      if (path === '/studio/histo' && req.method === 'GET') return json(200, studioHisto.depuis(addr, qs.get('depuis')));
      if (path !== '/studio/histo' && req.method === 'PUT') {
        let c;
        try { c = JSON.parse((await corps(req, 512 * 1024)).toString('utf8') || '{}'); }
        catch (e) { return json(413, { ok: false, raison: 'this chat is too long to sync' }); }
        const r = studioHisto.pose(addr, id, c);
        return json(r.ok ? 200 : r.code, r);
      }
      if (path !== '/studio/histo' && req.method === 'DELETE') {
        const r = studioHisto.supprime(addr, id, qs.get('maj'));
        return json(r.ok ? 200 : r.code, r);
      }
      return json(405, { ok: false, raison: 'method not allowed' });
    } catch (e) {
      /* Un fichier illisible n'est jamais ecrase : on refuse, et on le journalise. */
      console.error('[histo] ' + addr + ' : ' + (e && e.message || e));
      return json(503, { ok: false, raison: 'chat history is unavailable right now' });
    }
  }

  /* ARRÊTER une réponse en cours (SwoleMind et SwogeAgentic) : par la SESSION,
     jamais une adresse du corps — on n'arrête que ses propres réponses. Voir
     studio_chat.arrete pour la regle d'argent. */
  if (path === '/studio/chat/stop') {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type, authorization' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
    const jeton = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const qui = jeton ? sessionJoueur.lire(game.sessionSecret, jeton) : null;
    if (!qui) return json(401, { ok: false, raison: 'sign in with your wallet first' });
    let q;
    try { q = JSON.parse((await corps(req, 4096)).toString('utf8') || '{}'); } catch (e) { return json(400, { ok: false, raison: 'unreadable request' }); }
    const rids = (Array.isArray(q.rids) ? q.rids : [q.rid]).filter((x) => reprises.ridOk(x)).slice(0, 5);
    if (!rids.length) return json(400, { ok: false, raison: 'which answer? (rid)' });
    let n = 0;
    for (const x of rids) n += studioChat.arrete(qui, x);
    return json(200, { ok: true, arretes: n });
  }
  /* ==================== LE VERROU BIOMÉTRIQUE DU PORTEFEUILLE ====================
   * Face ID / Touch ID / passkey (WebAuthn), verifie par wallet_passkey.js. Verrou
   * de CONFORT : il cache l'ecran du portefeuille, il ne garde JAMAIS les fonds
   * (toute transaction passe par la signature du portefeuille). L'inscription
   * exige une SIGNATURE du portefeuille (preuve qu'on controle l'adresse) ; le
   * deverrouillage, lui, se prouve par le passkey. L'origine vient du client mais
   * n'est acceptee que si elle est dans notre liste (pas d'usurpation). */
  if (path === '/wallet/passkey/etat' || path === '/wallet/passkey/inscription/options'
      || path === '/wallet/passkey/inscription/verifie' || path === '/wallet/passkey/auth/options'
      || path === '/wallet/passkey/auth/verifie' || path === '/wallet/passkey/retire') {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
    let q;
    try { q = JSON.parse((await corps(req, 64 * 1024)).toString('utf8') || '{}'); } catch (e) { return json(400, { ok: false, raison: 'unreadable request' }); }
    const addr = /^0x[0-9a-fA-F]{40}$/.test(String(q.addr || '')) ? String(q.addr).toLowerCase() : null;
    if (!addr) return json(400, { ok: false, raison: 'a wallet address is required' });
    const creds = PASSKEYS.get(addr) || [];
    const origine = PASSKEY_ORIGINES.indexOf(String(q.origine || '')) >= 0 ? String(q.origine) : null;
    const besoinOrigine = /options\/?$|verifie$/.test(path);   /* la ceremonie WebAuthn a besoin de l'origine */
    if (besoinOrigine && !origine) return json(400, { ok: false, raison: 'this origin is not allowed for passkeys' });
    /* La preuve de propriete : une signature du portefeuille sur le nonce qu'on a emis. */
    const prouvePropriete = () => {
      const e = PASSKEY_NONCES.get(addr); PASSKEY_NONCES.delete(addr);
      if (!e || e.exp < Date.now()) return false;
      let who = null;
      try { who = ethers.utils.verifyMessage(passkeyMessage(addr, e.nonce), String(q.sig || '')); } catch (x) {}
      return who && who.toLowerCase() === addr;
    };
    try {
      if (path === '/wallet/passkey/etat') return json(200, { ok: true, actif: creds.length > 0 });

      if (path === '/wallet/passkey/inscription/options') {
        const nonce = require('crypto').randomBytes(16).toString('hex');
        PASSKEY_NONCES.set(addr, { nonce, exp: Date.now() + 5 * 60 * 1000 });
        const options = await walletPasskey.optionsInscription({ addr, rpId: PASSKEY_RP_ID, nom: q.nom, existantes: creds });
        return json(200, { ok: true, options, aSigner: passkeyMessage(addr, nonce) });
      }

      if (path === '/wallet/passkey/inscription/verifie') {
        if (!prouvePropriete()) return json(401, { ok: false, raison: 'enable Face ID again — the signature did not match this wallet, or it expired' });
        const cle = await walletPasskey.verifieInscription({ addr, reponse: q.reponse, rpId: PASSKEY_RP_ID, origin: origine });
        PASSKEYS.set(addr, (PASSKEYS.get(addr) || []).filter((c) => c.id !== cle.id).concat([cle])); passkeySauve();
        return json(200, { ok: true, actif: true });
      }

      if (path === '/wallet/passkey/auth/options') {
        if (!creds.length) return json(404, { ok: false, raison: 'no passkey registered for this wallet' });
        const options = await walletPasskey.optionsAuth({ addr, rpId: PASSKEY_RP_ID, existantes: creds });
        return json(200, { ok: true, options });
      }

      if (path === '/wallet/passkey/auth/verifie') {
        const credit = creds.find((c) => c.id === (q.reponse && q.reponse.id));
        if (!credit) return json(404, { ok: false, raison: 'unknown passkey' });
        const r = await walletPasskey.verifieAuth({ addr, reponse: q.reponse, rpId: PASSKEY_RP_ID, origin: origine, credit });
        credit.counter = r.newCounter; passkeySauve();
        return json(200, { ok: true });
      }

      if (path === '/wallet/passkey/retire') {
        /* Oublier les passkeys exige la MEME preuve d'adresse que l'inscription
           (la page demande d'abord un nonce par /inscription/options, le signe,
           et appelle ici). Sinon n'importe qui couperait le Face ID d'autrui. */
        if (!prouvePropriete()) return json(401, { ok: false, raison: 'the signature did not match this wallet, or it expired' });
        PASSKEYS.delete(addr); passkeySauve();
        return json(200, { ok: true, actif: false });
      }
    } catch (e) {
      console.error('[passkey] ' + (e && e.stack || e));
      return json(400, { ok: false, raison: String((e && e.message) || e).slice(0, 120) });
    }
    return json(404, { ok: false, raison: 'unknown passkey route' });
  }
  if (path === '/studio/chat' || path === '/studio/chat/catalogue' || path === '/studio/chat/solde' || path === '/studio/chat/voix') {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS',
                   'access-control-allow-headers': 'content-type, authorization' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (path === '/studio/chat/catalogue') {
      const cours = await studioChat.coursSwoge();
      const M = studioChat.MESURE;
      return json(200, Object.assign(studioChat.catalogue(cours, { anthropic: chatActif('anthropic'), openai: chatActif('openai'), xai: chatActif('xai'),
        venice: chatActif('venice'), openrouter: chatActif('openrouter'), deepseek: chatActif('deepseek'), mistral: chatActif('mistral'), perplexity: chatActif('perplexity'),
        gratuit: chatActif('gratuit') }), {
        /* Ce qu'on mesure, public : coût réel payé contre facturé. */
        mesure: { requetes: M.requetes, echecs: M.echecs, depassements: M.depassements, gratuits: M.gratuits,
                  coutUsd: Number(M.coutUsd.toFixed(4)), factureUsd: Number(M.factureUsd.toFixed(4)) },
        /* Le repli vocal serveur : la page s'en sert quand le navigateur ne sait
           pas transcrire (sinon elle prend son micro, gratuit). */
        voix: studioVoix.etat(cours),
      }));
    }
    const jeton = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const addr = jeton ? sessionJoueur.lire(game.sessionSecret, jeton) : null;
    if (path === '/studio/chat/solde') {
      if (!addr) return json(401, { ok: false, raison: 'sign in with your wallet first' });
      return json(200, { ok: true, adresse: addr, solde: game.balanceStr(addr) });
    }
    if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
    if (!addr) return json(401, { ok: false, raison: 'sign in with your wallet first' });
    /* ---- LE VOCAL (repli serveur) ----
     * La page envoie un clip (base64) quand le navigateur ne sait pas transcrire.
     * On transcrit, on facture la duree REELLE (comme le chat), on rend le texte :
     * la page le pose dans le composeur, le joueur l'envoie au modele de son choix. */
    if (path === '/studio/chat/voix') {
      if (!studioVoix.actif()) return json(503, { ok: false, raison: 'Voice is not switched on yet — type your message, or use your browser mic.' });
      let qv;
      try { qv = JSON.parse((await corps(req, 12 * 1024 * 1024)).toString('utf8') || '{}'); }
      catch (e) { return json(e && e.message === 'body too large' ? 413 : 400, { ok: false,
        raison: e && e.message === 'body too large' ? 'this clip is too long (keep it under 2 minutes)' : 'unreadable request' }); }
      const payV = payeurDe(addr, qv.payeur, 'voix');
      let rv;
      try {
        rv = await studioVoix.repond({ addr, audio: qv.audio, mime: qv.mime, secondesEstimees: qv.secondes },
          { cours: payV.cours, solde: payV.solde, fournit: (p) => studioVoix.transcris(p), canal: 'chat' });
      } catch (e) {
        console.error('[voix] ' + (e && e.stack || e));
        rv = { ok: false, code: 500, raison: 'server error — you were not charged' };
      }
      if (payV.credit) rv = enCredit(rv, addr);
      return json(rv.ok ? 200 : (rv.code || 500), rv);
    }
    if (!['anthropic', 'openai', 'xai', 'venice', 'openrouter', 'deepseek', 'mistral', 'gratuit'].some(chatActif)) return json(503, { ok: false, raison: 'The AI provider key is not set on the server yet.' });
    let q;
    /* 20 Mo : un PDF de 10 Mo en base64 (13,4 Mo) et quatre photos reduites
       par la page. Lu APRES la session : un inconnu ne peut rien envoyer. */
    try { q = JSON.parse((await corps(req, 20 * 1024 * 1024)).toString('utf8') || '{}'); }
    catch (e) { return json(e && e.message === 'body too large' ? 413 : 400, { ok: false,
      raison: e && e.message === 'body too large' ? 'attachments too large (max 20 MB per question)' : 'unreadable request' }); }
    res.writeHead(200, Object.assign({ 'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' }, cors));
    const envoie = (type, d) => { try { res.write('event: ' + type + '\ndata: ' + JSON.stringify(d) + '\n\n'); } catch (e) { /* client parti */ } };
    /* La page peut etre rechargee pendant la reponse : le serveur la finit et
       la facture quand meme, donc il la GARDE pour qu'elle la retrouve. */
    const rid = reprises.ridOk(q.rid) ? q.rid : null;
    if (rid) reprises.note(addr, rid, { genre: 'chat', status: 'pending', texte: '' });
    /* Qui paie : le credit en dollars (q.payeur 'credit') ou le $SWOGE du vault. */
    const pay = payeurDe(addr, q.payeur, 'chat:' + String(q.modele || '').slice(0, 30));
    let r;
    try {
      r = await studioChat.repond({ addr, rid, modele: q.modele, messages: q.messages, recherche: !!q.recherche, effort: q.effort }, {
        cours: pay.cours,
        solde: pay.solde,
        fournisseur: (p) => (p.m.fournisseur === 'anthropic' ? studioClaude.repond(p) : studioCompat.repond(p)),
        /* Un PDF joint : le compte exact de l'entree, demande a Anthropic avant de reserver. */
        compte: (p) => studioClaude.compte(p),
        actif: chatActif,
        surTexte: (t) => { if (rid) reprises.ajoute(addr, rid, t); envoie('texte', { t }); },
        surReflexion: () => envoie('etape', { quoi: 'reflexion' }),
        surRecherche: () => envoie('etape', { quoi: 'recherche' }),
        /* Une adresse de jeton collee : DexScreener, GoPlus, et le scan de la
           colonie (memes caches que /scan) — voir studio_jeton.js. */
        jetons: (a) => Promise.all(a.map((x) => studioJeton.fiche(x, { scan: (y) => aiColonie.scanJeton(y), actions: actionsRh() }))),
        surJeton: () => envoie('etape', { quoi: 'jeton' }),
      });
    } catch (e) {
      console.error('[chat] ' + (e && e.stack || e));
      r = { ok: false, code: 500, raison: 'server error — you were not charged' };
    }
    if (pay.credit) r = enCredit(r, addr);
    if (rid) reprises.note(addr, rid, Object.assign({}, r, { genre: 'chat', status: r.ok ? 'done' : 'failed' }));
    envoie(r.ok ? 'fin' : 'erreur', r);
    return res.end();
  }

    /* ==================== OSINT v2 ====================
   * Le noyau a faits : constats, contradictions, graphe derive, exports.
   * La route v1 (`/osint/<domaine>`) reste tant que la page v1 l utilise —
   * on ne casse pas une adresse qui tourne pour livrer la suivante.
   *
   * `.csv` et `.pdf` ne sont pas des routes separees : c est la MEME
   * enquete, rendue autrement. Un export qui relancerait le travail ferait
   * payer au site vise le fait qu on veuille un tableur. */
  /* ==================== BUG BOUNTY + OSINT (bugbounty.js) ====================
   * GET  /bugbounty                 → le texte de la case d'autorisation, ce que ca fait.
   * POST /bugbounty/preaudit {source} → audit statique d'une source Solidity (pas de cible, pas d'auth).
   * POST /bugbounty/recon {cible, programme?, attestation?} → recon LECTURE SEULE, si autorisee.
   * POST /bugbounty/watch {programmes, connus?} → classe la veille.
   * Une case ne rend rien legal : elle ATTESTE une autorisation (voir bugbounty.js). Aucune action
   * intrusive ici — recon via osint.js (robots.txt, UA, 403 = refus) et lecture de source. */
  /* ==================== LES BANCS PAPIER PRE-ENREGISTRES (repere.js) ====================
   * Suite de la chasse a l'edge (04/10) : AUCUN edge prouve. On mesure en papier,
   * regles figees d'avance, et tout se compare au taux sans risque (« ne rien faire »).
   * GET /reperes : l'etat des trois bancs + la ligne de repere. Lecture publique. */
  if (path === '/reperes') {
    res.setHeader('access-control-allow-origin', '*');
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({
      ok: true,
      riskFree: { annualPct: repere.TAUX_SANS_RISQUE * 100, note: 'Doing nothing earns this. Every bench is compared to it.' },
      enregistreLe: repere.ENREGISTRE_LE,
      benches: Object.values(REPERES).map((b) => b.vue()),
      note: 'Paper only, pre-registered (hours/thresholds fixed in advance). The edge hunt found nothing proven net of costs; these benches test the two closest leads without risking a cent.',
    }));
  }
  if (path === '/bugbounty' || path.startsWith('/bugbounty/')) {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (path === '/bugbounty' && req.method === 'GET') {
      return json(200, { ok: true, attestationTexte: bugbounty.ATTESTATION_TEXTE, primeForte: bugbounty.PRIME_FORTE,
        note: 'Non-intrusive recon and static code review only. A target must be in a bug-bounty program scope, '
          + 'OR you must tick the authorization box (which attests you own the target or have written permission).' });
    }
    if (path === '/bugbounty/myexposure' && req.method === 'GET') {
      /* TON reseau vu de l'exterieur : l'IP de TA connexion (autorisee par
         construction — c'est toi), lue passivement sur InternetDB. Aucun scan. */
      const moi = String(qui(req)).replace(/^::ffff:/, '');
      if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(moi)) return json(200, { ok: true, ip: moi, ports: [], vulns: [], hostnames: [], device: { type: 'your connection is IPv6 or behind a proxy — InternetDB covers public IPv4', confidence: 'low', evidence: [] }, note: 'Could not read a public IPv4 for your connection.' });
      const l2 = (RECHERCHES_SERVICES.get('me:' + moi) || []).filter((x) => Date.now() - x < 60e3);
      if (l2.length >= 6) return json(429, { ok: false, raison: 'slow down' });
      l2.push(Date.now()); RECHERCHES_SERVICES.set('me:' + moi, l2);
      return json(200, Object.assign({ mine: true }, await bugbounty.expositionIp(moi)));
    }
    if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
    const ip = compteurs.ip(qui(req)), t = Date.now(), l = (RECHERCHES_SERVICES.get('bb:' + ip) || []).filter((x) => t - x < 10 * 60e3);
    if (l.length >= 20) return json(429, { ok: false, raison: 'too many requests - try again in a few minutes' });
    l.push(t); RECHERCHES_SERVICES.set('bb:' + ip, l);
    let q; try { q = JSON.parse((await corps(req, 262144)).toString('utf8') || '{}'); } catch (e) { q = null; }
    if (!q) return json(400, { ok: false, raison: 'unreadable request' });
    try {
      if (path === '/bugbounty/preaudit') {
        if (!q.source || String(q.source).length < 20) return json(400, { ok: false, raison: 'paste the Solidity source in "source"' });
        return json(200, Object.assign({ ok: true }, bugbounty.preAudit(String(q.source).slice(0, 200000))));
      }
      if (path === '/bugbounty/watch') {
        return json(200, { ok: true, programmes: bugbounty.classeProgrammes(q.programmes || [], q.connus || []) });
      }
      if (path === '/bugbounty/exposure') {
        /* Exposition PASSIVE (Shodan InternetDB) : deja collectee, aucun paquet
           vers la cible. Memegarde que la recon (l'IP est la cible). */
        const a = bugbounty.autorisation({ cible: q.ip, programme: q.programme, attestation: q.attestation });
        if (!a.ok) return json(403, { ok: false, raison: a.raison, attestationTexte: bugbounty.ATTESTATION_TEXTE });
        if (a.mode === 'attested' && a.journal) { try { bugbounty.journaliseAttestation(Object.assign({ via: 'exposure', ip: compteurs.ip(qui(req)) }, a.journal)); } catch (e) { return json(503, { ok: false, raison: 'could not log the attestation; nothing fetched' }); } }
        return json(200, await bugbounty.expositionIp(q.ip));
      }
      if (path === '/bugbounty/cansell') {
        /* « Puis-je revendre ? » (can_i_sell) sur un jeton Robinhood Chain : l'epreuve de
           sortie de la colonie, LECTURE SEULE (devis d'aller-retour, LP brulee). Pas de cible
           a autoriser : on lit une piscine publique, comme le scan. Payant pour les agents via
           /agentic/call/can_i_sell ; ici, gratuit pour la page, borne par le debit /bugbounty. */
        const adr = String(q.address || q.addr || '').toLowerCase();
        if (!/^0x[0-9a-f]{40}$/.test(adr)) return json(400, { ok: false, raison: 'address must be 0x followed by 40 hex characters' });
        try { const r = await aiColonie.epreuveDeSortie(adr); return json(200, Object.assign({ ok: true }, r)); }
        catch (e) { return json(503, { ok: false, raison: 'can_i_sell unavailable: ' + String((e && e.message) || e).slice(0, 120) }); }
      }
      if (path === '/bugbounty/explain') {
        /* Couche d'explication IA (Claude) sur une faille DEJA trouvee : explication,
           CVSS, correctif. Defensif (pas d'exploit). Pas de cible, pas d'autorisation. */
        if (!q.finding) return json(400, { ok: false, raison: 'send the finding to explain' });
        return json(200, await bugbounty.expliqueFinding(q.finding, q.source));
      }
      if (path === '/bugbounty/pkgvulns') {
        /* Vulnerabilites d'une dependance (OSV.dev) : donnee publique, comme NVD — aucune cible, pas d'autorisation. */
        return json(200, await bugbounty.vulnsPaquet({ ecosystem: q.ecosystem, name: q.name, version: q.version }));
      }
      if (path === '/bugbounty/subdomains' || path === '/bugbounty/scans') {
        /* Decouverte de surface PASSIVE d'un domaine (CT logs / scans publics) :
           meme garde que la recon (le domaine est la cible). */
        const a = bugbounty.autorisation({ cible: q.domaine || q.cible, programme: q.programme, attestation: q.attestation });
        if (!a.ok) return json(403, { ok: false, raison: a.raison, attestationTexte: bugbounty.ATTESTATION_TEXTE });
        if (a.mode === 'attested' && a.journal) { try { bugbounty.journaliseAttestation(Object.assign({ via: path.slice(11), ip: compteurs.ip(qui(req)) }, a.journal)); } catch (e) { return json(503, { ok: false, raison: 'could not log the attestation; nothing fetched' }); } }
        const cible = q.domaine || q.cible;
        return json(200, await (path === '/bugbounty/subdomains' ? bugbounty.sousDomaines(cible) : bugbounty.scansConnus(cible)));
      }
      if (path === '/bugbounty/onion') {
        /* Veille .onion DEFENSIVE (tor.js) : desactivee sans TOR_SOCKS, meme garde
           que la recon (programme OU case attestee), lecture seule (GET). */
        const tor = require('./tor');
        const r = await tor.litOnion(q.url, { programme: q.programme, attestation: q.attestation });
        return json(r.ok ? 200 : (/Tor is not configured/.test(r.raison || '') ? 503 : 403), r);
      }
      if (path === '/bugbounty/recon') {
        const a = bugbounty.autorisation({ cible: q.cible, programme: q.programme, attestation: q.attestation });
        if (!a.ok) return json(403, { ok: false, raison: a.raison, attestationTexte: bugbounty.ATTESTATION_TEXTE });
        if (a.mode === 'attested' && a.journal) { try { bugbounty.journaliseAttestation(Object.assign({ ip: compteurs.ip(qui(req)) }, a.journal)); } catch (e) { return json(503, { ok: false, raison: 'could not log the attestation; recon not run' }); } }
        const r = await bugbounty.recon({ cible: q.cible, programme: q.programme, attestation: q.attestation });
        return json(r.ok ? 200 : 403, r);
      }
      return json(404, { ok: false, raison: 'unknown bugbounty route' });
    } catch (e) { return json(503, { ok: false, raison: 'bugbounty error: ' + String((e && e.message) || e).slice(0, 120) }); }
  }
  /* ----------------------------------------------------- UN AGENT PAR JETON
   * Modele AgencyPad porte sur Robinhood Chain (05/10). Phase 1, etape 5 :
   *   GET  /agent/jeton/<0xtoken>          → l agent d un jeton (lecture publique), ou null
   *   GET  /agent/jetons?creator=0x..      → les agents d un createur (public)
   *   GET  /agent/personas                 → les personas et modeles proposes
   *   POST /agent/attach {token,createur,persona,objectif?,modele?,cadenceMin?,pouvoirs?} → ADMIN
   *   POST /agent/toggle {token,createur,actif}                                           → ADMIN
   *   POST /agent/preview {token,symbole?,avecImage?}  → apercu du prochain post, NE PUBLIE RIEN → ADMIN
   * L attache est reservee au proprietaire (ADMIN_KEY) le temps de la demo ; le
   * self-service du createur (verifier que la session EST le createur on-chain
   * via l event LaunchedInstant) viendra a l etape suivante. Rien ici ne poste
   * ni ne depense : l apercu lit seulement (marche, GoPlus, can_i_sell). */
  if (path === '/agent' || path.startsWith('/agent/')) {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    const admin = !!cfg.ADMIN_KEY && !bloque(req) && memeCle(req.headers['x-admin-key'] || '', cfg.ADMIN_KEY);
    if (path === '/agent/personas' && req.method === 'GET') {
      return json(200, { ok: true, personas: agentJeton.PERSONAS, modeles: agentJeton.MODELES, pouvoirs: agentJeton.POUVOIRS,
        note: 'Money powers (buyback/trade/airdrop) can be declared but are inert until the trader stage ships behind its own execute flag.' });
    }
    if (path === '/agent/annuaire' && req.method === 'GET') {
      /* L annuaire public des agents : pour la page du site. Lecture seule, jamais les secrets. */
      const agents = REGISTRE_AGENTS.toutes().slice(0, 100).map((a) => Object.assign({}, a, {
        hasX: COMPTES_X.aDesCreds(a.token), handle: COMPTES_X.handleDe(a.token),
        posts: MUR_AGENTS.compte(a.token), dernierPost: MUR_AGENTS.recent(a.token, 1)[0] || null,
        fuelUsd: FUEL_AGENTS.vue(a.token).soldeUsd, tresorUsd: TRESOR_AGENTS.vue(a.token).soldeUsd }));
      return json(200, { ok: true, agents, total: REGISTRE_AGENTS.compte(), horloge: process.env.AGENT_HORLOGE === '1' });
    }
    const mFeed = path.match(/^\/agent\/jeton\/(0x[0-9a-fA-F]{40})\/feed$/);
    if (mFeed && req.method === 'GET') {
      const q = new URLSearchParams(req.url.split('?')[1] || '');
      return json(200, { ok: true, token: mFeed[1].toLowerCase(), handle: COMPTES_X.handleDe(mFeed[1]),
        posts: MUR_AGENTS.recent(mFeed[1], Math.min(50, Math.max(1, Number(q.get('n')) || 20))) });
    }
    const mTrades = path.match(/^\/agent\/jeton\/(0x[0-9a-fA-F]{40})\/trades$/);
    if (mTrades && req.method === 'GET') {
      /* Le journal des gestes d argent — EN PAPIER (signer_papier). Rien de reel. */
      const q = new URLSearchParams(req.url.split('?')[1] || '');
      return json(200, { ok: true, token: mTrades[1].toLowerCase(), mode: 'paper', tresor: TRESOR_AGENTS.vue(mTrades[1]),
        trades: SIGNER_AGENTS.journal(mTrades[1], Math.min(50, Math.max(1, Number(q.get('n')) || 20))) });
    }
    const mMetr = path.match(/^\/agent\/jeton\/(0x[0-9a-fA-F]{40})\/metrics$/);
    if (mMetr && req.method === 'GET') {
      /* Les metriques X de l agent (impressions/likes) + le resume « ce qui marche ».
         Public (lecture). Sans compte X relie : resume vide, aucune erreur. */
      try { const r = await mesureAgent(mMetr[1]); return json(200, Object.assign({ ok: true, token: mMetr[1].toLowerCase() }, r)); }
      catch (e) { return json(200, { ok: true, token: mMetr[1].toLowerCase(), resume: agentMesure.resume([]), posts: [] }); }
    }
    const mRead = path.match(/^\/agent\/jeton\/(0x[0-9a-fA-F]{40})$/);
    if (mRead && req.method === 'GET') {
      const ag = REGISTRE_AGENTS.parJeton(mRead[1]);
      /* L autonomie (runway) : combien de temps l agent peut penser avec son carburant. */
      const runway = agentCaisse.autonomie(FUEL_AGENTS.vue(mRead[1]).soldeUsd, COUT_POST_USD, ag && ag.cadenceMin);
      return json(200, { ok: true, agent: ag, hasX: COMPTES_X.aDesCreds(mRead[1]), handle: COMPTES_X.handleDe(mRead[1]),
        hasTg: COMPTES_TG.aDesCreds(mRead[1]), telegram: COMPTES_TG.chatDe(mRead[1]),
        fuel: FUEL_AGENTS.vue(mRead[1]), tresor: TRESOR_AGENTS.vue(mRead[1]), runway, recuTotalUsd: CAISSE_RECU.vue(mRead[1]).soldeUsd });
    }
    if (path === '/agent/jetons' && req.method === 'GET') {
      const c = String((new URLSearchParams(req.url.split('?')[1] || '')).get('creator') || '');
      if (!/^0x[0-9a-fA-F]{40}$/.test(c)) return json(400, { ok: false, raison: 'pass ?creator=0x...' });
      return json(200, { ok: true, agents: REGISTRE_AGENTS.parCreateur(c) });
    }
    if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
    let q; try { q = JSON.parse((await corps(req, 262144)).toString('utf8') || '{}'); } catch (e) { q = null; }
    if (!q) return json(400, { ok: false, raison: 'unreadable request' });
    /* PUBLIC, limite : l apercu AVANT lancement. Le createur goute le post de son
       agent depuis une persona+objectif ad hoc, sans jeton attache, sans faits
       (pas encore de pool), sans publier. Compose seulement (modele bon marche). */
    if (path === '/agent/preview_config') {
      const ipc = compteurs.ip(qui(req)), tc = Date.now(), lc = (RECHERCHES_SERVICES.get('agc:' + ipc) || []).filter((x) => tc - x < 10 * 60e3);
      if (lc.length >= 20) return json(429, { ok: false, raison: 'too many requests - try again in a few minutes' });
      lc.push(tc); RECHERCHES_SERVICES.set('agc:' + ipc, lc);
      const z = '0x' + '0'.repeat(40);
      const v = agentJeton.valide({ token: z, createur: z, persona: q.persona, modele: q.modele, objectif: q.objectif, langue: q.langue });
      if (v.erreur) return json(400, { ok: false, raison: v.erreur });
      const post = await require('./agent_poste').compose({ persona: v.config.persona, objectif: v.config.objectif, langue: v.config.langue,
        symbole: q.symbole, nom: q.nom, faits: [] });
      return json(200, { ok: true, persona: v.config.persona, personaLabel: agentJeton.PERSONAS[v.config.persona].label, post });
    }
    /* PUBLIC, signé : le CRÉATEUR du jeton attache/règle/met en pause SON agent
       sans clé admin. La preuve est revérifiée côté serveur à chaque geste :
       (1) le portefeuille a signé message(token, ts) → on récupère le signataire ;
       (2) on lit `instant(token).creator` sur la chaîne ; on n agit que s ils
       concordent. Le créateur stocké est TOUJOURS celui lu on-chain, jamais une
       adresse prise dans la requête. */
    if (path === '/agent/attach_createur' || path === '/agent/toggle_createur') {
      const ipc = compteurs.ip(qui(req)), tc = Date.now(), lc = (RECHERCHES_SERVICES.get('agcr:' + ipc) || []).filter((x) => tc - x < 10 * 60e3);
      if (lc.length >= 20) return json(429, { ok: false, raison: 'too many requests - try again in a few minutes' });
      lc.push(tc); RECHERCHES_SERVICES.set('agcr:' + ipc, lc);
      /* Le geste est lie a la signature : 'pause' pour toggle, 'configure' pour attach. */
      const geste = path === '/agent/toggle_createur' ? 'pause' : 'configure';
      const preuve = await preuveCreateur(q, geste);
      if (!preuve.ok) return json(preuve.code || 403, { ok: false, raison: preuve.raison });
      marquePreuve(q);
      if (path === '/agent/toggle_createur') {
        const r = REGISTRE_AGENTS.bascule(q.token, preuve.createur, !!q.actif);
        return json(r.ok ? 200 : (r.code || 400), r);
      }
      /* Le pool vient de la chaîne (preuve.pool), jamais de la requête : on ne laisse
         pas le créateur pointer son agent sur un autre pool que celui de son jeton. */
      const r = REGISTRE_AGENTS.attache({ token: q.token, createur: preuve.createur, pool: preuve.pool || undefined, persona: q.persona,
        objectif: q.objectif, modele: q.modele, cadenceMin: q.cadenceMin, pouvoirs: q.pouvoirs, langue: q.langue,
        symbole: q.symbole, nom: q.nom, postsParJourMax: q.postsParJourMax, rachat: q.rachat });
      return json(r.ok ? 200 : (r.code || 400), r);
    }
    /* PUBLIC, signé : le CRÉATEUR relie le compte X de SON jeton, sans clé admin.
       Tango OAuth 1.0a en mode PIN, en deux appels, chacun gardé par la MÊME preuve
       (signature + createur on-chain). On ne touche jamais aux jetons d accès du
       créateur : X nous les rend, agent_x les chiffre aussitôt. */
    if (path === '/agent/x/begin' || path === '/agent/x/finish' || path === '/agent/x/unlink') {
      const ipc = compteurs.ip(qui(req)), tc = Date.now(), lc = (RECHERCHES_SERVICES.get('agxl:' + ipc) || []).filter((x) => tc - x < 10 * 60e3);
      if (lc.length >= 20) return json(429, { ok: false, raison: 'too many requests - try again in a few minutes' });
      lc.push(tc); RECHERCHES_SERVICES.set('agxl:' + ipc, lc);
      /* 'unlink-x' pour delier, 'link-x' pour begin/finish : le geste entre dans la signature. */
      const geste = path === '/agent/x/unlink' ? 'unlink-x' : 'link-x';
      const preuve = await preuveCreateur(q, geste);
      if (!preuve.ok) return json(preuve.code || 403, { ok: false, raison: preuve.raison });
      marquePreuve(q);
      const token = String(q.token).toLowerCase();
      xEnCoursNettoie();
      if (path === '/agent/x/unlink') {
        const u = COMPTES_X.oublie(token);
        return json(u.ok ? 200 : (u.code || 400), u);
      }
      if (path === '/agent/x/begin') {
        const d = await agentXOAuth.debut();
        if (!d.ok) return json(d.code || 502, { ok: false, raison: d.raison });
        if (X_EN_COURS.size > 500) return json(503, { ok: false, raison: 'too many linking sessions in flight — try again shortly' });
        X_EN_COURS.set(d.oauth_token, { secret: d.oauth_token_secret, token, createur: preuve.createur, t: Date.now() });
        /* On ne rend QUE l URL d autorisation et l identifiant de session ; le secret reste ici. */
        return json(200, { ok: true, oauth_token: d.oauth_token, authorizeUrl: d.authorizeUrl });
      }
      /* finish : le PIN + la session ouverte au begin. On vérifie que la session
         appartient bien à CE jeton et à CE créateur (jamais détourner une autre). */
      const sess = X_EN_COURS.get(String(q.oauth_token || ''));
      if (!sess || sess.token !== token || sess.createur !== preuve.createur) return json(400, { ok: false, raison: 'the linking session expired — start again' });
      const fx = await agentXOAuth.fin(String(q.oauth_token), sess.secret, q.pin);
      if (!fx.ok) return json(fx.code || 502, { ok: false, raison: fx.raison });
      X_EN_COURS.delete(String(q.oauth_token));
      const c = COMPTES_X.connecte(token, { accessToken: fx.accessToken, accessSecret: fx.accessSecret, handle: fx.handle });
      if (!c.ok) return json(c.code || 400, c);
      return json(200, { ok: true, handle: c.handle });
    }
    /* PUBLIC, signé : le CRÉATEUR relie (ou délie) le BOT TELEGRAM de SON jeton.
       Pas d OAuth : il fournit un jeton de bot (BotFather) + l id du groupe. On
       confirme en direct (getChat) que le bot atteint le groupe, puis on chiffre le
       jeton du bot au repos. Même preuve que les autres gestes (signature + créateur
       on-chain). Le jeton du bot ne ressort jamais. */
    if (path === '/agent/tg/connect' || path === '/agent/tg/unlink') {
      const ipc = compteurs.ip(qui(req)), tc = Date.now(), lc = (RECHERCHES_SERVICES.get('agtg:' + ipc) || []).filter((x) => tc - x < 10 * 60e3);
      if (lc.length >= 20) return json(429, { ok: false, raison: 'too many requests - try again in a few minutes' });
      lc.push(tc); RECHERCHES_SERVICES.set('agtg:' + ipc, lc);
      const geste = path === '/agent/tg/unlink' ? 'unlink-tg' : 'link-tg';
      const preuve = await preuveCreateur(q, geste);
      if (!preuve.ok) return json(preuve.code || 403, { ok: false, raison: preuve.raison });
      marquePreuve(q);
      const token = String(q.token).toLowerCase();
      if (path === '/agent/tg/unlink') {
        const u = COMPTES_TG.oublie(token);
        return json(u.ok ? 200 : (u.code || 400), u);
      }
      const c = COMPTES_TG.connecte(token, { botToken: q.botToken, chatId: q.chatId });
      if (!c.ok) return json(c.code || 400, c);
      /* On confirme que le bot atteint vraiment le groupe (et on recupere le titre). */
      const info = await COMPTES_TG.chatInfo(token);
      if (!info || info.erreur) { COMPTES_TG.oublie(token); return json(502, { ok: false, raison: 'the bot could not reach that group — add it to the group (as admin to pin). ' + ((info && info.erreur) || '') }); }
      COMPTES_TG.majTitre(token, info.titre || null);
      return json(200, { ok: true, chatId: c.chatId, titre: info.titre || null, type: info.type || null });
    }
    /* PUBLIC, signé : le CRÉATEUR recharge le carburant de SON agent avec son CRÉDIT
       en dollars (lui-meme alimente en USDC via x402 sur /credit/topup). C est NOTRE
       revenu : il paie nos API. Le montant passe par la cascade (carburant d abord).
       On debite le credit du portefeuille qui a prouve etre le createur on-chain. */
    if (path === '/agent/fuel/buy') {
      const ipc = compteurs.ip(qui(req)), tc = Date.now(), lc = (RECHERCHES_SERVICES.get('agfb:' + ipc) || []).filter((x) => tc - x < 10 * 60e3);
      if (lc.length >= 20) return json(429, { ok: false, raison: 'too many requests - try again in a few minutes' });
      lc.push(tc); RECHERCHES_SERVICES.set('agfb:' + ipc, lc);
      const preuve = await preuveCreateur(q, 'fuel');
      if (!preuve.ok) return json(preuve.code || 403, { ok: false, raison: preuve.raison });
      marquePreuve(q);
      const token = String(q.token).toLowerCase();
      const usd = Math.round(Number(q.usd) * 100) / 100;
      if (!(usd > 0) || usd > 1000) return json(400, { ok: false, raison: 'usd must be between 0 and 1000' });
      /* On debite le credit en dollars du createur (achete en USDC via x402). */
      const f = credits().factu(preuve.createur, 'fuel its AI agent');
      const rs = await f.reserve(usd);
      if (!rs.ok) return json(402, { ok: false, raison: rs.raison, topup: MOI_URL + '/credit/topup' });
      await f.regle(rs.jeton, usd);
      /* La cascade : carburant d abord (notre revenu), puis tresor, puis rachat. */
      const part = agentCaisse.repartit(usd, CAISSE_RECU.vue(token).soldeUsd);
      if (part.fuel > 0) FUEL_AGENTS.credite(token, part.fuel, 'buy');
      if (part.tresor > 0) TRESOR_AGENTS.credite(token, part.tresor, 'buy');
      if (part.rachat > 0) TRESOR_AGENTS.credite(token, part.rachat, 'rachat-earmark');
      CAISSE_RECU.credite(token, usd, 'buy');
      return json(200, { ok: true, token, paidUsd: usd, repartition: part,
        fuel: FUEL_AGENTS.vue(token).soldeUsd, creditRestantUsd: credits().soldeUsd(preuve.createur) });
    }
    if (!admin) return json(403, { ok: false, raison: 'owner only for now (x-admin-key)' });
    try {
      if (path === '/agent/attach') {
        const r = REGISTRE_AGENTS.attache({ token: q.token, createur: q.createur, pool: q.pool, persona: q.persona,
          objectif: q.objectif, modele: q.modele, cadenceMin: q.cadenceMin, pouvoirs: q.pouvoirs, langue: q.langue });
        return json(r.ok ? 200 : (r.code || 400), r);
      }
      if (path === '/agent/toggle') {
        const r = REGISTRE_AGENTS.bascule(q.token, q.createur, !!q.actif);
        return json(r.ok ? 200 : (r.code || 400), r);
      }
      if (path === '/agent/preview') {
        const token = String(q.token || '').toLowerCase();
        if (!/^0x[0-9a-f]{40}$/.test(token)) return json(400, { ok: false, raison: 'token must be 0x + 40 hex' });
        const agent = REGISTRE_AGENTS.parJeton(token);
        if (!agent) return json(404, { ok: false, raison: 'no agent for this token — attach one first' });
        /* Les adaptateurs de lecture, montes sur le pool/jeton de cet agent. Chacun
           est protege dans agent_faits.recolte : une source muette n efface pas les autres. */
        const recolteDeps = {
          marche: agent.pool ? (async () => { const r = await fetch('https://api.dexscreener.com/latest/dex/pairs/robinhood/' + agent.pool, { signal: AbortSignal.timeout(12000) }); const j = await r.json().catch(() => ({})); return j.pair || (j.pairs && j.pairs[0]) || null; }) : undefined,
          goplus: (async () => { const r = await fetch('https://api.gopluslabs.io/api/v1/token_security/4663?contract_addresses=' + token, { signal: AbortSignal.timeout(12000) }); const j = await r.json().catch(() => ({})); return (j.result && (j.result[token] || j.result[token.toLowerCase()])) || null; }),
          cansell: (async () => { const e = await aiColonie.epreuveDeSortie(token); if (!e || !e.trouve) return null; return { allerRetourPct: e.retour && typeof e.retour.pct === 'number' ? e.retour.pct : undefined, lpVerrouille: !!(e.lp && (e.lp.brulee || e.lp.verrouille || e.lp.locked)) }; }),
        };
        const r = await agentDemo.apercu(
          { token, symbole: q.symbole, nom: q.nom, lien: q.lien, avecImage: !!q.avecImage, precedents: Array.isArray(q.precedents) ? q.precedents.slice(0, 5) : [] },
          { registre: REGISTRE_AGENTS, recolteDeps, image: q.avecImage ? (p) => require('./x_post').genereImageVerifiee(p) : undefined });
        return json(r.ok ? 200 : (r.code || 503), r);
      }
      if (path === '/agent/x/connect') {
        /* Relie le compte X d un jeton (owner-only le temps de la demo ; le flux OAuth
           cote createur viendra). Les secrets sont chiffres au repos (agent_x). */
        const r = COMPTES_X.connecte(q.token, { accessToken: q.accessToken, accessSecret: q.accessSecret, handle: q.handle });
        return json(r.ok ? 200 : (r.code || 400), r);
      }
      if (path === '/agent/x/forget') {
        const r = COMPTES_X.oublie(q.token);
        return json(r.ok ? 200 : (r.code || 400), r);
      }
      if (path === '/agent/fuel/topup') {
        /* Verser du carburant (en dollars) a un agent. Le volume le financera plus tard
           via collectFees ; ici le proprietaire peut l amorcer. Comptabilite, pas d argent on-chain. */
        const r = FUEL_AGENTS.credite(q.token, Number(q.usd), 'topup');
        return json(r.ok ? 200 : 400, r);
      }
      if (path === '/agent/treasury/topup') {
        /* Verser au TRESOR papier d un jeton (fonds investissables). Comptabilite, pas d argent on-chain. */
        const r = TRESOR_AGENTS.credite(q.token, Number(q.usd), q.source === 'fees' ? 'fees' : 'topup');
        return json(r.ok ? 200 : 400, r);
      }
      if (path === '/agent/caisse/alimente') {
        /* Alimenter la caisse d un agent : on repartit le montant via la cascade
           (carburant d abord = notre revenu, puis tresor, puis rachat au-dela d un seuil).
           Source = les frais de trading du jeton (le proprietaire recolte sa part de
           tresor on-chain et l affecte ici) OU une recharge. Comptabilite, pas d argent
           deplace ici. Le cumul recu borne les paliers. */
        const token = String(q.token || '').toLowerCase();
        if (!/^0x[0-9a-f]{40}$/.test(token)) return json(400, { ok: false, raison: 'token must be 0x + 40 hex' });
        /* Deux facons d appeler : `usd` (montant direct a affecter), ou `ofFeeShareUsd`
           (notre part de frais pour ce jeton → on en prend AGENT_FEE_TO_FUEL_PCT %). */
        const usd = Number(q.ofFeeShareUsd) > 0 ? Math.round(Number(q.ofFeeShareUsd) * (AGENT_FEE_TO_FUEL_PCT / 100) * 100) / 100 : Number(q.usd);
        if (!(usd > 0)) return json(400, { ok: false, raison: 'pass usd>0, or ofFeeShareUsd>0 (we take ' + AGENT_FEE_TO_FUEL_PCT + '% of it)' });
        /* La MEME cascade que l auto-financement (#6), factorisee dans crediteCaisse. */
        const c = crediteCaisse(token, usd, q.source);
        return json(200, { ok: true, token, recu: usd, repartition: c.repartition,
          fuel: c.fuel, tresor: c.tresor, recuTotalUsd: c.recuTotalUsd });
      }
      if (path === '/agent/trader/decide') {
        /* La boucle trader EN PAPIER : pare-feu → policy → signer papier → compta. Rien de reel.
           Le pool vient du REGISTRE (jamais de l intention). Le devis est un placeholder papier
           (impact modele a 1 %) ; le vrai devis miroir viendra avec l execution reelle (8c). */
        const token = String(q.token || '').toLowerCase();
        const agent = REGISTRE_AGENTS.parJeton(token);
        if (!agent) return json(404, { ok: false, raison: 'no agent for this token' });
        if (!agent.pool) return json(400, { ok: false, raison: 'this token has no pool on record' });
        const r = await traderDecide(token, q.action, Number(q.montantUsd), q.justification);
        return json(200, Object.assign({ ok: r.decide === 'signed-paper', mode: 'paper' }, r));
      }
      if (path === '/agent/esprit/tour') {
        /* Une pulsation de l esprit d UN agent (pour essayer). Il pense avec le vrai modele,
           lit ses outils, et agit (post / rachat papier), finance par le carburant. */
        const token = String(q.token || '').toLowerCase();
        const agent = REGISTRE_AGENTS.parJeton(token);
        if (!agent) return json(404, { ok: false, raison: 'no agent for this token' });
        if (!agent.actif) return json(409, { ok: false, raison: 'this agent is paused' });
        const r = await penseAgent(agent);
        return json(200, Object.assign({ ok: true }, r));
      }
      if (path === '/agent/horloge/tour') {
        /* Un tour manuel de l ordonnanceur (pour essayer). Le tour periodique, lui,
           ne tourne que si AGENT_HORLOGE=1 (voir le demarrage). */
        const r = await tourAgents({ max: Math.min(8, Math.max(1, Number(q.max) || 8)) });
        return json(200, Object.assign({ ok: true }, r));
      }
      return json(404, { ok: false, raison: 'unknown agent route' });
    } catch (e) { return json(503, { ok: false, raison: 'agent error: ' + String((e && e.message) || e).slice(0, 120) }); }
  }
  if (path === '/osint/v2' || path.startsWith('/osint/v2/')) {
    const q = new URLSearchParams(req.url.split('?')[1] || '');
    let brut = path === '/osint/v2' ? String(q.get('q') || '').trim()
      : decodeURIComponent(path.slice('/osint/v2/'.length));
    let format = 'json';
    const ext = brut.match(/\.(csv|pdf|json)$/i);
    if (ext) { format = ext[1].toLowerCase(); brut = brut.slice(0, -ext[0].length); }
    res.setHeader('access-control-allow-origin', '*');

    /* La forme d abord, le debit ensuite : une faute de frappe ne touche
       aucun service, donc elle ne doit pas consommer le quota. */
    const cible = osintNoyau.detecte(brut);
    if (!cible) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ erreur: 'Not a recognised target. Paste a domain, an IP, a website address, '
        + 'an on-chain address, or an e-mail / username to check its exposure.' }));
    }
    const def = osintNoyau.ENTITES[cible.type];
    if (!def.graine && !def.selecteur) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ erreur: osintNoyau.REFUS_GRAINE[cible.type] || 'Not a starting point.' }));
    }
    const passif = q.get('passif') === '1';
    const cle = 'v2|' + osintNoyau.cleEntite(cible) + '|' + (passif ? 'p' : 'a');
    let r = null;
    const garde = OSINTS.get(cle);
    if (garde && Date.now() - garde.t < OSINT_TTL) r = garde.r;
    if (!r) {
      if (!osintDebit(req)) {
        res.writeHead(429, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ erreur: 'too many reports, wait a minute' }));
      }
      try {
        r = await osintNoyau.enquete(cible, { passifSeulement: passif });
        r.graphe = osintNoyau.graphe(r);
        osintNoyau.noteHistorique(r);
        OSINTS.set(cle, { t: Date.now(), r });
        if (OSINTS.size > 400) for (const [k, v] of OSINTS) if (Date.now() - v.t > OSINT_TTL) OSINTS.delete(k);
      } catch (e) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(JSON.stringify({ erreur: String(e.message || e).slice(0, 400) }));
      }
    }
    const nom = 'swoge-osint-' + String(cible.valeur).replace(/[^a-z0-9.@+-]/gi, '_').slice(0, 60);
    if (format === 'csv') {
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8',
                           'content-disposition': 'attachment; filename="' + nom + '.csv"',
                           'cache-control': 'public, max-age=300' });
      return res.end(osintNoyau.versCSV(r));
    }
    if (format === 'pdf') {
      const b = osintNoyau.versPDF(r);
      res.writeHead(200, { 'content-type': 'application/pdf',
                           'content-disposition': 'attachment; filename="' + nom + '.pdf"',
                           'content-length': b.length, 'cache-control': 'public, max-age=300' });
      return res.end(b);
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300' });
    return res.end(JSON.stringify(r));
  }

  /* Ce que la suite sait faire, et ce qui est eteint faute de cle. La page
     le montre : un connecteur muet parce qu il manque une cle ne doit pas
     se lire comme une source qui n a rien trouve. */
  if (path === '/osint/connecteurs') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8',
                         'access-control-allow-origin': '*', 'cache-control': 'public, max-age=60' });
    return res.end(JSON.stringify({
      entites: Object.keys(osintNoyau.ENTITES).map((t) => Object.assign(
        { type: t }, { graine: !!osintNoyau.ENTITES[t].graine, selecteur: !!osintNoyau.ENTITES[t].selecteur,
                       quoi: osintNoyau.ENTITES[t].quoi })),
      refus: osintNoyau.REFUS_GRAINE,
      connecteurs: osintNoyau.connecteurs().map((c) => ({
        nom: c.nom, consomme: c.consomme, produit: c.produit, mode: osintNoyau.mode(c),
        hote: c.hote, parMinute: c.parMinute, cout: c.cout,
        actif: osintNoyau.actif(c), cle: c.cle || null })),
      regles: osintNoyau.REGLES.map((r) => ({ nom: r.nom, gravite: r.gravite })),
      limites: osintNoyau.LIMITES_RAPPORT,
    }));
  }

  /* L historique, minimise par construction : la cible, la date, les
     comptes. Pas les faits — ils vivent dans le cache le temps de leur TTL
     et n ont pas a rester sur le disque parce que quelqu un a tape un
     domaine une fois. */
  if (path === '/osint/historique') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8',
                         'access-control-allow-origin': '*', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({
      note: 'Targets and counts only. Facts are not kept on disk.',
      entrees: osintNoyau.historique(Number(new URLSearchParams(req.url.split('?')[1] || '').get('n')) || 50),
    }));
  }

  /* Le releve papier PARTAGE de swoge_predict : win / raté, gains / pertes de
     la banque, qui s accumulent sur le serveur comme la colonie. Lisible
     depuis le site (CORS), jamais autre chose que du papier. */
  if (path === '/predict/etat') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8',
                         'access-control-allow-origin': '*', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(predictServeur.etat()));
  }

  /* Etage 1 PancakeSwap : les vrais rounds on-chain, la vraie côte, la porte
     EV — tout en papier. Lisible depuis le site. */
  if (path === '/predict/pancake') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8',
                         'access-control-allow-origin': '*', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(predictPancake.etat()));
  }

  /* Le launchpad V4 : l'adresse du portefeuille de deploiement et l'etape. Public, jamais la cle. */
  if (path === '/launchpad/v4') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8',
                         'access-control-allow-origin': '*', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(deploiementV4.etat()));
  }
  if (path === '/launchpad/v4weth') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8',
                         'access-control-allow-origin': '*', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(deploiementV4Weth.etat()));
  }

  /* ---- LANCER UN JETON V4 DEPUIS LA PAGE DU LAUNCHPAD (03/10) ----
   * « Je vois pas le bouton pour choisir de lancer avec un pool WETH ou $SWOGE. » La page pose le
   * pool, le nom, le symbole et les liens ; le serveur prepare l'offre avec les MEMES refus que
   * l'agent (lancement_v4.propose : copies d'actions tokenisees, grands tickers, « SWOGE », liens).
   * Il ne signe rien et ne voit aucune cle : c'est le portefeuille du joueur qui envoie
   * createToken (lance_v4.js), et la page refuse toute offre hors des deux launchpads relus. */
  if (path === '/launchpad/v4/offre') {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
    if (!offreDebit(req)) return json(429, { ok: false, raison: 'too many tries - wait a minute' });
    let q;
    try { q = JSON.parse((await corps(req, 4096)).toString('utf8') || '{}'); } catch (e) { return json(400, { ok: false, raison: 'unreadable request' }); }
    const r = await lancementV4.propose({ pool: q.pool, name: q.name, symbol: q.symbol, website: q.website, twitter: q.twitter, telegram: q.telegram });
    return json(r.ok ? 200 : 400, r);
  }
  /* La page dit qu'un lancement demande sur Telegram est parti (tx). Rien n'est annonce sans
     relecture du recu sur la chaine (tg_lance.annonce) ; meme debit que les offres. */
  if (path === '/launchpad/v4/lance') {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
    if (!offreDebit(req)) return json(429, { ok: false, raison: 'too many tries - wait a minute' });
    let q;
    try { q = JSON.parse((await corps(req, 1024)).toString('utf8') || '{}'); } catch (e) { return json(400, { ok: false, raison: 'unreadable request' }); }
    try { const r = await tgLance.annonce({ tg: q.tg, tx: q.tx }); return json(r.ok ? 200 : 400, r); }
    catch (e) { return json(502, { ok: false, raison: 'could not read the chain right now' }); }
  }

  /* ---- LANCER UN JETON SUR SOLANA via Pump.fun (05/10) ----
     NON CUSTODIAL : la page genere le mint et signe avec le portefeuille Solana du
     createur. Le serveur ne fait que RELAYER les deux appels Pump.fun/PumpPortal
     (eviter le CORS cote navigateur) ; aucune cle ici. Public, debite comme les offres. */
  if (path === '/launchpad/solana/metadata' || path === '/launchpad/solana/offre') {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
    if (!offreDebit(req)) return json(429, { ok: false, raison: 'too many tries - wait a minute' });
    if (path === '/launchpad/solana/metadata') {
      let q; try { q = JSON.parse((await corps(req, 6 * 1024 * 1024)).toString('utf8') || '{}'); } catch (e) { return json(400, { ok: false, raison: 'unreadable request (image too large? keep it under ~4 MB)' }); }
      const image = Buffer.from(String(q.imageBase64 || '').replace(/^data:[^,]+,/, ''), 'base64');
      try {
        const r = await solanaPump.metadataIpfs({ name: q.name, symbol: q.symbol, description: q.description, twitter: q.twitter, telegram: q.telegram, website: q.website, image, imageType: q.imageType }, {});
        return json(r.ok ? 200 : 502, r);
      } catch (e) { return json(502, { ok: false, raison: 'pump.fun metadata error' }); }
    }
    let q; try { q = JSON.parse((await corps(req, 8192)).toString('utf8') || '{}'); } catch (e) { return json(400, { ok: false, raison: 'unreadable request' }); }
    try {
      const r = await solanaPump.offreCreation({ publicKey: q.publicKey, mint: q.mint, name: q.name, symbol: q.symbol, uri: q.uri, devBuySol: q.devBuySol }, {});
      return json(r.ok ? 200 : 502, r);
    } catch (e) { return json(502, { ok: false, raison: 'PumpPortal error' }); }
  }

  /* Polymarket AI : le releve de la colonie papier (poly_papier.js). Public, lisible depuis le site. */
  if (path === '/poly/etat') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8',
                         'access-control-allow-origin': '*', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(polyPapier.etat()));
  }

  /* ---- LE RELEVE D UN DOMAINE ----
   * Publique, sans cle : c est le meme pari que le scan de jeton — la porte
   * par ou entre quelqu un qui n a jamais entendu parler de SWOGE.
   *
   * L entree est un DOMAINE. Il n existe pas de variante de cette route qui
   * prenne un nom, un mail ou un numero : la garantie est dans le chemin de
   * code, pas dans le formulaire. */
  if (path === '/osint' || path.startsWith('/osint/')) {
    const brut = path === '/osint'
      ? String(new URLSearchParams(req.url.split('?')[1] || '').get('d') || '').trim()
      : decodeURIComponent(path.slice('/osint/'.length));
    res.setHeader('access-control-allow-origin', '*');
    /* La forme d abord, le debit ensuite : une faute de frappe ne touche
       aucun site tiers, donc elle ne doit pas consommer le quota. */
    const dom = osint.normaliseDomaine(brut);
    if (!dom) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ erreur: 'paste a domain like example.com — this tool cannot be searched by a person' }));
    }
    const garde = OSINTS.get(dom);
    if (garde && Date.now() - garde.t < OSINT_TTL) {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300' });
      return res.end(JSON.stringify(garde.r));
    }
    if (!osintDebit(req)) {
      res.writeHead(429, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ erreur: 'too many domain reports, wait a minute' }));
    }
    try {
      const r = await osint.osint(dom);
      OSINTS.set(dom, { t: Date.now(), r });
      if (OSINTS.size > 400) for (const [k, v] of OSINTS) if (Date.now() - v.t > OSINT_TTL) OSINTS.delete(k);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300' });
      return res.end(JSON.stringify(r));
    } catch (e) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ erreur: String(e.message || e).slice(0, 160) }));
    }
  }

  /* L'observatoire Solana / Ethereum (etape 1, observer seulement) : public, comme la colonie. */
  if (path === '/ai/observatoire') {
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(Object.assign({ actif: process.env.OBSERVATOIRE === '1' }, observatoire.vue())));
  }
  /* Le contexte de marche BTC/ETH (22/10/2026, marche_contexte.js) : la serie horaire, le rattrapage, le
     regime courant. Observation seule, memes en-tetes que la colonie. MARCHE_CONTEXTE=0 : { actif: false }. */
  if (path === '/ai/marche') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(marcheContexte ? marcheContexte.vue() : { actif: false }));
  }
  if (path === '/ai/colonie') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8',
                         'access-control-allow-origin': '*',
                         'cache-control': 'no-store' });
    /* En pause (AI_COLONIE=0), la vue le DIT : la page sert le dernier etat
       connu, et sans ce drapeau il se lirait comme une colonie en panne. */
    return res.end(JSON.stringify(Object.assign({ pause: cfg.AI_COLONIE !== '1' }, aiColonie.vue())));
  }
  /* Le detecteur smart money (13/10/2026) : public et en LECTURE, comme la
     colonie. Les routes ne lisent que la base locale, jamais le reseau ; une
     adresse se valide avant tout (400 sinon) ; 30 lectures par minute et par
     IP (comme osintDebit). Eteint : { actif: false }. */
  if (path === '/ai/smart' || path.startsWith('/ai/smart/')) {
    const entete = { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'cache-control': 'no-store' };
    if (!smartDebit(req)) { res.writeHead(429, entete); return res.end(JSON.stringify({ erreur: 'too many requests' })); }
    const I = smartMoney && smartMoney.instance;
    if (path === '/ai/smart') {
      res.writeHead(200, entete);
      return res.end(JSON.stringify(I ? I.vue() : { actif: false, pret: false, mode: 'off' }));
    }
    /* Le journal PUBLIC des alertes (16/10/2026, smart_public.js) : la base
       locale seulement, les champs construits par gabarit, jamais le texte
       prive. ?depuis=<id> : les nouvelles alertes et la mesure de celles qui
       avancent encore. Meme debit, memes en-tetes que le reste de /ai/smart. */
    if (path === '/ai/smart/alertes') {
      const d = require('./smart_public').litDepuis(new URLSearchParams(req.url.split('?')[1] || '').get('depuis'));
      if (d === null) { res.writeHead(400, entete); return res.end(JSON.stringify({ erreur: 'invalid depuis' })); }
      res.writeHead(200, entete);
      return res.end(JSON.stringify(I && I.alertesPubliques ? I.alertesPubliques(d) : { actif: false, raison: 'detector off', alertes: [], vivantes: [], bilan: null }));
    }
    /* Le carnet des lancements (21/10/2026, lancements_carnet.js) : chaque lancement Pons et IGNITION,
       ses metadonnees, son suivi a +1 h ... +30 j ; le bilan par trait refuse de conclure sous 40. */
    /* L'histoire complete de Pons (21/10/2026, pons_histoire.js) : avancement du rapatriement. */
    if (path === '/ai/smart/histoire') {
      res.writeHead(200, entete);
      return res.end(JSON.stringify(I && I.histoire ? I.histoire() : { actif: false }));
    }
    if (path === '/ai/smart/lancements') {
      res.writeHead(200, entete);
      return res.end(JSON.stringify(I && I.carnetLancements ? I.carnetLancements() : { actif: false }));
    }
    /* L'observateur de courbe precoce (23/10/2026, courbe_precoce.js) : la fenetre
       0-60 min ou la colonie est aveugle, en OBSERVATION STRICTE (aucun achat). */
    if (path === '/ai/smart/observe') {
      res.writeHead(200, entete);
      return res.end(JSON.stringify(I && I.observe ? I.observe() : { actif: false }));
    }
    const genre = { '/ai/smart/jeton': 'jeton', '/ai/smart/wallet': 'wallet', '/ai/smart/createur': 'createur' }[path];
    const a = String(new URLSearchParams(req.url.split('?')[1] || '').get('a') || '');
    if (!genre) { res.writeHead(404, entete); return res.end(JSON.stringify({ erreur: 'not found' })); }
    if (!/^0x[0-9a-fA-F]{40}$/.test(a)) { res.writeHead(400, entete); return res.end(JSON.stringify({ erreur: 'invalid address' })); }
    const r = I ? I[genre](a.toLowerCase()) : null;
    if (!r) { res.writeHead(404, entete); return res.end(JSON.stringify({ erreur: I && I.vue().pret ? 'unknown address' : 'detector off or not ready', actif: !!(smartMoney && smartMoney.actif) })); }
    res.writeHead(200, entete);
    return res.end(JSON.stringify(r));
  }
  /* ======================= ARRIVER D'UNE AUTRE CHAINE =======================
   *
   * Publique, et elle doit l'etre : un joueur qui n'a pas encore un jeton s'en
   * sert avant de pouvoir prouver quoi que ce soit. Ce qui la protege, ce n'est
   * pas une cle, c'est son etroitesse — voir relay.js : liste fermee de
   * provenances, destination imposee, montant borne.
   *
   * L'argent ne passe jamais par nous : Relay livre a l'adresse du joueur.
   * Notre cle sert seulement a obtenir l'adresse de depot, et elle reste ici.
   */
  if (path === '/relay/depuis') {
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*',
                         'cache-control': 'public, max-age=300' });
    return res.end(JSON.stringify({ actif: relay.actif(), provenances: relay.provenances() }));
  }
  if (path === '/relay/depot') {
    const qs = new URLSearchParams(req.url.split('?')[1] || '');
    res.setHeader('access-control-allow-origin', '*');
    try {
      const r = await relay.adresseDepot(qs.get('de'), qs.get('vers'), qs.get('montant'));
      console.log(`[relay] adresse de depot ${r.symbole} → ${String(qs.get('vers')).slice(0, 10)}…`);
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify(r));
    } catch (e) {
      /* Le 503 a un sens precis : la cle n'est pas posee. La page s'en sert
         pour retomber sur le lien vers Relay au lieu d'afficher une panne. */
      const code = e.statut || 502;
      if (code !== 400) console.warn('[relay] depot :', e.message);
      res.writeHead(code, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: String(e.message || e).slice(0, 200) }));
    }
  }
  /* Le chiffrage en dollars du montant saisi. Route SEPAREE de /relay/depot :
     elle est appelee a chaque frappe (amortie cote page) et ne doit ouvrir
     aucune adresse de depot. Un echec ici n'est pas une panne — la page
     n'affiche pas la ligne, et le depot part quand meme. */
  if (path === '/relay/prix') {
    const qs = new URLSearchParams(req.url.split('?')[1] || '');
    res.setHeader('access-control-allow-origin', '*');
    try {
      const r = await relay.prix(qs.get('de'), qs.get('vers'), qs.get('montant'));
      res.writeHead(200, { 'content-type': 'application/json',
                           /* Quinze secondes : le cours ne bouge pas assez en
                              quinze secondes pour tromper qui que ce soit, et
                              ca absorbe les allers-retours d'un joueur qui
                              corrige son montant chiffre par chiffre. */
                           'cache-control': 'public, max-age=15' });
      return res.end(JSON.stringify(r));
    } catch (e) {
      const code = e.statut || 502;
      res.writeHead(code, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: String(e.message || e).slice(0, 200) }));
    }
  }
  if (path === '/relay/etat') {
    const qs = new URLSearchParams(req.url.split('?')[1] || '');
    res.setHeader('access-control-allow-origin', '*');
    try {
      const r = await relay.etat(qs.get('id'));
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return res.end(JSON.stringify(r));
    } catch (e) {
      res.writeHead(e.statut || 502, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: String(e.message || e).slice(0, 200) }));
    }
  }

  /* ------------------------------------------------- la page publique d'un joueur
   *
   * `/j/<nom>` — l'adresse qu'un joueur partage. Elle est rendue ICI et non
   * sur le site parce que Telegram, X et Discord lisent la page eux-memes
   * sans executer aucun JavaScript : sans balises `og:` dans le document
   * renvoye, le lien colle reste nu, et un lien nu ne se propage pas.
   *
   * Publique et sans cle : c'est le principe. Elle ne porte que ce qui est
   * deja dehors — nom, niveau, grosses victoires deja annoncees au canal —
   * et jamais un solde. */
  if (path.startsWith('/j/')) {
    const nom = decodeURIComponent(path.slice(3)).trim();
    const addr = game.parNom(nom);
    const vue = addr ? game.profilPage(addr) : null;
    res.writeHead(vue ? 200 : 404, { 'content-type': 'text/html; charset=utf-8',
                                     'cache-control': 'public, max-age=60' });
    return res.end(vue ? profilpage.rend(vue) : profilpage.absent(nom));
  }
  /* Les memes donnees en JSON, pour qui veut les afficher autrement. */
  if (path.startsWith('/api/j/')) {
    const nom = decodeURIComponent(path.slice(7)).trim();
    const addr = game.parNom(nom);
    res.writeHead(addr ? 200 : 404, { 'content-type': 'application/json; charset=utf-8',
                                      'access-control-allow-origin': '*' });
    return res.end(JSON.stringify(addr ? game.profilPage(addr) : { error: 'no such player' }));
  }

  /* ------------------------------------------------------- la preuve d'equite
   *
   * PUBLIQUE, et elle doit l'etre : une preuve derriere une cle n'est pas une
   * preuve. On y trouve l'empreinte en cours, les graines DEJA RETIREES DU
   * SERVICE avec leur periode, et les formules jeu par jeu. La graine en cours
   * n'y figure jamais — la publier laisserait predire les manches a venir. */
  if (path === '/fairness') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8',
                         'access-control-allow-origin': '*' });
    return res.end(JSON.stringify(game.equite(), null, 2));
  }
  // Adsgram rewarded-video postback (server-to-server). Adsgram GETs this when a
  // user finishes a video: /adsgram/reward?userid=[TelegramId]&key=SECRET.
  // We verify the shared secret, credit the (capped) reward and push the new
  // balance to the player's live sockets. Always 200 on a valid key so Adsgram
  // doesn't retry a cooldown/cap as a failure; 403 only on a bad/absent key.
  if (path === '/adsgram/reward') {
    const qs = new URLSearchParams(req.url.split('?')[1] || '');
    const userid = qs.get('userid') || qs.get('userId') || qs.get('user_id') || '';
    const rkey = qs.get('key') || '';
    if (!cfg.ADSGRAM_KEY || rkey !== cfg.ADSGRAM_KEY) {
      res.writeHead(403, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: 'forbidden' }));
    }
    const r = game.grantAdReward(userid);
    if (r.ok) {
      persistSoon();
      toAddr(r.addr, { type: 'adReward', reward: r.reward, balance: r.balance, ad: game.adState(r.addr), bonus: game.bonusState(r.addr) });
      console.log(`[adsgram] rewarded ${userid} → ${r.addr} +${r.reward} $SWOGE`);
    } else {
      console.log(`[adsgram] no reward for ${userid}: ${r.reason}`);
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(r));
  }
  /* ---- SE CONNECTER ----
   *
   * La cle part en POST, dans un corps, jamais dans une adresse. On rend un
   * jeton de session dans un cookie que le script ne peut pas lire, et le csrf
   * dans le corps de la reponse — c'est la page qui le gardera en memoire.
   */
  if (path === '/admin/login') {
    if (req.method !== 'POST') { res.writeHead(405); return res.end('POST only'); }
    if (!cfg.ADMIN_KEY) return refuse(req, res, false);
    if (bloque(req)) { res.writeHead(429, { 'content-type': 'application/json' });
                       return res.end(JSON.stringify({ error: 'too many attempts — wait 10 minutes' })); }
    let don = {};
    try { don = JSON.parse((await corps(req, 4096)).toString('utf8') || '{}'); } catch (e) {}
    if (!memeCle(don.key || '', cfg.ADMIN_KEY)) {
      rate(req, false);
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'wrong key' }));
    }
    rate(req, true);
    const s = ouvreSession('admin', qui(req));
    poseCookie(res, req, s.jeton);
    adminlog.ajoute({ acteur: 'admin', action: 'login', cible: null, ip: qui(req) });
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, csrf: s.csrf }));
  }
  if (path === '/admin/logout') {
    const j = cookieDe(req, 'swadm');
    if (j) sessions.delete(j);
    retireCookie(res, req);
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }
  /* La bibliotheque ethers, servie PAR NOUS.
   *
   * Elle venait de cdnjs. Chaque ouverture du panneau envoyait donc a un tiers
   * l'adresse complete de la page — cle comprise, a l'epoque ou elle y etait —
   * dans l'en-tete `Referer`. Et un CDN compromis executait son code sur la
   * page qui signe les transactions du proprietaire. Le fichier est deja dans
   * node_modules ; le servir ne coute rien. */
  if (path === '/admin/ethers.js') {
    if (!authed) return refuse(req, res, false);
    try {
      const p = require.resolve('ethers/dist/ethers.umd.min.js');
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8',
                           'cache-control': 'public, max-age=86400' });
      return res.end(require('fs').readFileSync(p));
    } catch (e) {
      res.writeHead(500, { 'content-type': 'application/javascript' });
      return res.end('/* ethers introuvable : ' + String(e.message).replace(/\*/g, '') + ' */');
    }
  }
  // Private owner dashboard (HTML)
  if (path === '/admin') {
    /* ---- LE PONT POUR LE MARQUE-PAGE ----
     *
     * `?key=` n'ouvre plus rien nulle part ailleurs. Ici, et ici seulement, il
     * pose le cookie et REDIRIGE vers une adresse propre. La cle quitte la
     * barre d'adresse a la premiere seconde, et les requetes suivantes n'en
     * portent plus. Sans ce pont, le marque-page existant cesserait de
     * fonctionner du jour au lendemain sans dire pourquoi — et la reaction
     * naturelle serait de remettre la cle partout. */
    const q = new URLSearchParams(req.url.split('?')[1] || '').get('key');
    if (q && !session && cfg.ADMIN_KEY && !bloque(req) && memeCle(q, cfg.ADMIN_KEY)) {
      rate(req, true);
      const s = ouvreSession('admin', qui(req));
      poseCookie(res, req, s.jeton);
      adminlog.ajoute({ acteur: 'admin', action: 'login', cible: 'via ?key= (marque-page)',
                        ip: qui(req) });
      console.warn('[secu] connexion par ?key= : la cle est passee dans une adresse. ' +
                   'Mettez votre marque-page sur /admin tout court.');
      res.writeHead(302, { location: '/admin' });
      return res.end();
    }
    /* Pas de session : on rend la PAGE DE CONNEXION, pas une erreur. Un 401 nu
       laisse devant une page blanche quelqu'un qui a simplement une session
       expiree. */
    if (!session && !authed) {
      if (!cfg.ADMIN_KEY) return refuse(req, res, true);
      rate(req, false);
      res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(admin.connexion());
    }
    rate(req, true);
    /* Le csrf voyage DANS LA PAGE. Un tiers ne peut pas la lire, donc il ne
       peut pas l'obtenir — c'est ce qui rend le jeton utile. */
    const s = session || ouvreSession('admin', qui(req));
    if (!session) poseCookie(res, req, s.jeton);
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(admin.page(s.csrf));
  }
  // Liste des joueurs (prive, meme cle admin que /stats). Filtre optionnel ?q=
  /* L'image d'un joueur. Publique : elle s'affiche deja a la table, la cacher
     derriere une cle n'apporterait rien. Le cache du navigateur evite de la
     redemander a chaque manche. */
  if (path.startsWith('/avatar/')) {
    const a = path.slice('/avatar/'.length).toLowerCase();
    const img = avatars.lit(a);
    if (!img) { res.writeHead(404); return res.end('no avatar'); }
    res.writeHead(200, { 'content-type': img.mime, 'content-length': img.corps.length,
                         'cache-control': 'public, max-age=300',
                         'access-control-allow-origin': '*' });
    return res.end(img.corps);
  }
  /* Le nom d'un joueur. Public pour la meme raison que son image : il
     s'affiche deja a la table et dans les classements, le cacher derriere
     une cle n'apporterait rien. Sert au portefeuille, qui ne parle qu'a la
     chaine et n'a donc aucune session pour le demander autrement.
     `nomPublic` lit la carte SANS creer de fiche — voir sa note. */
  if (path.startsWith('/nom/')) {
    const a = path.slice('/nom/'.length).toLowerCase();
    const n = game.nomPublic(a);
    if (!n) { res.writeHead(400); return res.end('bad address'); }
    const corps = JSON.stringify(n);
    res.writeHead(200, { 'content-type': 'application/json',
                         'content-length': Buffer.byteLength(corps),
                         'cache-control': 'public, max-age=300',
                         'access-control-allow-origin': '*' });
    return res.end(corps);
  }
  /* Retirer l'image d'un joueur — reserve a l'administration : c'est la seule
     reponse possible si quelqu'un met devant les autres joueurs une image qui
     n'a rien a y faire. */
  /* Le brulage. Le serveur ne brule pas lui-meme : les jetons sont dans le
     coffre, et seule la cle du proprietaire peut les en sortir. La page
     d'administration fait la transaction avec son portefeuille, puis vient
     deposer la PREUVE ici — un hash que n'importe qui peut verifier. C'est
     alors, et alors seulement, que le canal l'annonce. */
  /* Le controle des depots d'un joueur : ce que dit le journal, ce que dit
     l'etat, et l'ecart. C'est le seul endroit qui permette de repondre a
     « j'ai depose et ca n'est pas arrive » autrement qu'en croyant sur
     parole — les deux fichiers sont ecrits separement, ils se contredisent
     quand quelque chose s'est perdu. */
  /* ======================= CE QUI EST JOUE =======================
   *
   * Privee comme le reste du tableau de bord : elle donne le detail de
   * l'activite, joueurs distincts compris. En HTML plutot qu'en JSON, parce
   * qu'on l'ouvre depuis un telephone pour repondre a une question simple —
   * « est-ce que quelqu'un joue au Plinko ? » — et qu'un JSON brut a lire au
   * pouce ne repond a rien.
   */
  /* ---- CE QUI EST JOUE, EN DONNEES ----
   *
   * `/usage` etait une page HTML separee, referencee nulle part : il fallait
   * connaitre l'adresse par coeur. Trois surfaces d'administration existaient
   * — /admin, /usage, /health — et une seule etait trouvable.
   *
   * On ne la reecrit pas : les chiffres viennent des memes `usageJours()` et
   * `usageJour()`. On les rend en JSON, et l'onglet Jeux du panneau les peint.
   * La page HTML reste en place pour qui l'avait en marque-page.
   */
  if (path === '/usage.json') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    const q = new URLSearchParams(req.url.split('?')[1] || '');
    const combien = Math.max(1, Math.min(30, parseInt(q.get('jours') || '7', 10) || 7));
    const jours = game.usageJours();
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({
      joursConnus: jours.length,
      jours: jours.slice(0, combien).map((j) => {
        const l = game.usageJour(j);
        return { jour: j, lignes: l,
                 total: l.reduce((t, x) => ({
                   manches: t.manches + x.manches,
                   mise: Number((t.mise + x.mise).toFixed(6)),
                   rendu: Number((t.rendu + x.rendu).toFixed(6)),
                   net: Number((t.net + x.net).toFixed(6)),
                 }), { manches: 0, mise: 0, rendu: 0, net: 0 }) };
      }),
    }, null, 2));
  }
  if (path === '/usage') {
    if (!authed) return refuse(req, res, true);
    rate(req, true);
    const jours = game.usageJours();
    const qs2 = new URLSearchParams(req.url.split('?')[1] || '');
    const combien = Math.max(1, Math.min(30, parseInt(qs2.get('jours') || '7', 10) || 7));
    const esc = (x) => String(x).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    const n = (x) => Number(x || 0).toLocaleString('en-US', { maximumFractionDigits: 0 });
    let h = '<!doctype html><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>SWOGE — ce qui est joue</title>' +
      '<style>body{margin:0;padding:16px;background:#0B0E16;color:#EAF2FF;' +
      'font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}' +
      'h2{margin:22px 0 8px;font-size:15px;color:#FFC53D}' +
      'table{width:100%;border-collapse:collapse;margin-bottom:6px}' +
      'th,td{padding:6px 6px;text-align:right;border-bottom:1px solid rgba(255,255,255,.08)}' +
      'th:first-child,td:first-child{text-align:left}' +
      'th{font-size:11px;text-transform:uppercase;letter-spacing:.6px;color:#7E8FAC}' +
      '.n{color:#7CFF9B}.p{color:#F2685E}.v{color:#8DA0C4;font-size:12px}</style>' +
      /* Elle n'est plus un cul-de-sac : ces memes chiffres vivent maintenant
         dans l'onglet Jeux du panneau, avec le reste. */
      '<p class="v"><a href="/admin#jeux" style="color:#FFC53D">&larr; ces chiffres sont dans le panneau, onglet Jeux</a></p>' +
      `<p class="v">${jours.length} jour(s) enregistre(s) · les ${combien} derniers</p>`;
    if (!jours.length) {
      h += '<p class="v">Rien encore. La mesure commence au premier tour joue apres ce deploiement — ' +
           'elle ne peut pas raconter le passe.</p>';
    }
    for (const j of jours.slice(0, combien)) {
      const l = game.usageJour(j);
      const tot = l.reduce((t, x) => ({ m: t.m + x.manches, mise: t.mise + x.mise, net: t.net + x.net }),
                           { m: 0, mise: 0, net: 0 });
      h += `<h2>${esc(j)}</h2><table><tr><th>jeu</th><th>manches</th><th>joueurs</th>` +
           '<th>mise</th><th>retour</th><th>net maison</th></tr>';
      for (const x of l) {
        h += `<tr><td>${esc(x.jeu)}</td><td>${n(x.manches)}</td>` +
             `<td>${n(x.joueurs)}${x.auDela ? '+' : ''}</td><td>${n(x.mise)}</td>` +
             `<td>${x.retour === null ? '—' : x.retour + '%'}</td>` +
             `<td class="${x.net >= 0 ? 'n' : 'p'}">${n(x.net)}</td></tr>`;
      }
      h += `<tr><td><b>tout</b></td><td><b>${n(tot.m)}</b></td><td></td><td><b>${n(tot.mise)}</b></td>` +
           `<td></td><td class="${tot.net >= 0 ? 'n' : 'p'}"><b>${n(tot.net)}</b></td></tr></table>`;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(h);
  }

  if (path === '/audit') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    const qs = new URLSearchParams(req.url.split('?')[1] || '');
    const a = String(qs.get('addr') || '').toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(a)) { res.writeHead(400); return res.end('addr=0x…'); }
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(game.verifieDepots(a), null, 2));
  }
  /* La reparation. Plafonnee par l'ecart constate : on ne peut rien creer
     avec, seulement rendre ce que l'etat a perdu. */
  if (path === '/repare') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    const d = await donPost(req);
    const a = String(d.addr || '').toLowerCase();
    const nonV = gardeEcriture(req, session, 'repare', d.motif);
    if (nonV) return refusEcriture(res, nonV);
    try {
      const avant = game.balanceStr(a);
      const r = game.repareDepots(a);
      persist();                       // tout de suite, pas dans une seconde
      toAddr(a, { type: 'deposit', balance: game.balanceStr(a) });
      adminlog.ajoute({ acteur, action: 'repare', cible: a, motif: d.motif,
                        avant, apres: game.balanceStr(a), ip: qui(req) });
      console.log(`[repare] ${a} +${r.rendu} $SWOGE (depot perdu, retrouve au journal)`);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(r, null, 2));
    } catch (e) {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  }
  /* Une sauvegarde a la demande — avant chaque operation risquee. Celle qu'on
     declenche soi-meme vaut mieux que celle qu'on aurait voulu avoir. */
  if (path === '/backup') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    const nonVB = gardeEcriture(req, session, 'backup', 'x');
    if (nonVB) return refusEcriture(res, nonVB);
    const r = await sauvegarde('a la demande');
    adminlog.ajoute({ acteur, action: 'backup', cible: null,
                      apres: r.ok ? `${r.joueurs} joueurs, ${Math.round((r.octets || 0) / 1024)} Ko`
                                  : 'ECHEC : ' + (r.error || '?'), ip: qui(req) });
    res.writeHead(r.ok ? 200 : 500, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(r));
  }
  /* ================= TELECHARGER TOUTES LES DONNEES =================
   *
   * Le meme fichier que celui qui part sur Telegram, mais dans le navigateur.
   * Une sauvegarde qui dort sur la machine qu'elle protege ne protege rien :
   * celle-ci finit sur un disque a soi. */
  if (path === '/export') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    /* Le MEME fichier que celui qui part sur Telegram — images de profil
       comprises. `archiveComplete` ecrit l'etat du moment avant de le lire :
       sans ca on exporterait le dernier fichier ecrit, qui peut avoir dix
       secondes de retard — dix secondes de manches et de depots. */
    const { gz, etat, photos, histoire } = archiveComplete();
    const nom = `swoge-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}-${etat.players.length}j.json.gz`;
    res.writeHead(200, {
      'content-type': 'application/gzip',
      'content-length': gz.length,
      'content-disposition': `attachment; filename="${nom}"`,
      'x-swoge-joueurs': String(etat.players.length),
      'x-swoge-photos': String(photos.n),
      'x-swoge-journaux': String(histoire.n),
    });
    console.log(`[export] ${etat.players.length} joueurs, ${photos.n} photos, ${histoire.n} journaux, ` +
                `${(gz.length / 1024).toFixed(1)} Ko → ${qui(req)}`);
    return res.end(gz);
  }

  /* ===================== REMETTRE LE FICHIER =====================
   *
   * Le jour ou l'on en a besoin, on est dans le pire moment possible. Cette
   * route est donc ecrite pour ce moment-la, pas pour un jour calme :
   *
   *   1. elle REGARDE d'abord. Sans ?confirm=REPLACE-ALL elle ne remplace
   *      rien : elle dit ce que l'archive contient et ce qu'on perdrait ;
   *   2. elle GARDE l'etat actuel avant d'y toucher, dans un fichier date. Une
   *      restauration ratee se defait ;
   *   3. elle REFUSE une archive vide par-dessus un casino peuple, sauf a le
   *      demander explicitement — c'est la signature d'un mauvais fichier ;
   *   4. elle FERME les sockets : un joueur dont la page garde en memoire un
   *      solde d'avant la restauration verrait deux chiffres differents et
   *      croirait qu'on lui a pris quelque chose.
   */
  if (path === '/import') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    const qs = new URLSearchParams(req.url.split('?')[1] || '');
    const repond = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj, null, 2));
    };
    if (req.method !== 'POST')
      return repond(405, { error: 'POST the .json or .json.gz file as the request body' });

    // ---- lire le corps, sans laisser quelqu'un remplir la memoire
    const MAX = 200 * 1024 * 1024;
    const bouts = []; let taille = 0, trop = false;
    for await (const b of req) {
      taille += b.length;
      if (taille > MAX) { trop = true; break; }
      bouts.push(b);
    }
    if (trop) return repond(413, { error: 'file too large' });
    if (!taille) return repond(400, { error: 'empty body — POST the backup file itself' });
    let brut = Buffer.concat(bouts);

    // ---- gzip ou JSON : on reconnait au nombre magique, pas au nom
    if (brut[0] === 0x1f && brut[1] === 0x8b) {
      try { brut = zlib.gunzipSync(brut); }
      catch (e) { return repond(400, { error: 'the .gz archive is damaged and was NOT restored: ' + e.message }); }
    }
    let etat;
    try { etat = JSON.parse(brut.toString('utf8')); }
    catch (e) { return repond(400, { error: 'not readable JSON: ' + e.message }); }
    if (!etat || !Array.isArray(etat.players))
      return repond(400, { error: 'this file is not a SWOGE state (no players list)' });

    /* ---- CE QU'ON VERRAIT CHANGER. On le calcule avant de decider, et on le
       rend meme quand on remplace : c'est la ligne qu'on relira plus tard. */
    const sommeDue = (g) => {
      const b = g.owedBreakdown();
      return Number(ethers.utils.formatUnits(b.balances.add(b.staked).add(b.pending).add(b.jackpot), cfg.DECIMALS));
    };
    /* Le temoin ne sert qu'a chiffrer ce que l'archive DOIT aux joueurs. On
       lui donne les fiches deja lues plutot que de reparser le fichier : avec
       les images et les journaux dedans, une archive fait des dizaines de
       megaoctets, et l'analyser deux fois sur un serveur qui tient tous les
       soldes en memoire n'apporte rien. `hydrate` ne fait que LIRE cette
       liste — il construit des fiches neuves a partir d'elle. */
    const temoin = new (require('./game').Game)();
    temoin.hydrate({ players: etat.players, jackpotPot: etat.jackpotPot });
    const apercu = {
      fichier: { joueurs: etat.players.length, duAuxJoueurs: sommeDue(temoin) },
      actuel: { joueurs: game.players.size, duAuxJoueurs: sommeDue(game) },
    };
    apercu.difference = Number((apercu.fichier.duAuxJoueurs - apercu.actuel.duAuxJoueurs).toFixed(6));

    if (qs.get('confirm') !== 'REPLACE-ALL')
      return repond(200, { remplace: false, ...apercu,
        pourRemplacer: 'repost the same file with &confirm=REPLACE-ALL',
        avertissement: 'this replaces EVERY balance, stake, friendship and history with the file' });

    /* Le garde ne s'applique qu'a la VRAIE restauration. Le premier envoi ne
       fait que regarder le fichier — exiger un motif pour regarder ferait
       taper un motif a quelqu'un qui ne sait pas encore s'il va restaurer. */
    const motifR = qs.get('motif') || req.headers['x-admin-motif'] || '';
    const nonVR = gardeEcriture(req, session, 'restore', motifR);
    if (nonVR) return repond(nonVR === 'this endpoint needs POST' ? 405 : 400,
                             { remplace: false, error: nonVR });

    if (!etat.players.length && game.players.size > 0 && qs.get('force') !== '1')
      return repond(400, { remplace: false, ...apercu,
        error: `the file has 0 players and the live casino has ${game.players.size}. ` +
               'That is what a wrong file looks like. Add &force=1 if you really mean it.' });

    // ---- 1) on garde l'etat actuel, date, avant d'y toucher
    let filet = null;
    try {
      persistComplet();          // le filet doit contenir TOUT l'etat
      filet = store.FILE + '.avant-restauration-' + new Date().toISOString().replace(/[:.]/g, '-');
      fs.copyFileSync(store.FILE, filet);
      /* On journalise AVANT de remplacer. Si la restauration echoue a
         mi-chemin, la ligne qui dit qu'on a essaye est deja ecrite — et c'est
         precisement le cas ou on aura besoin de le savoir. Le journal admin
         vit hors de state.json, donc la restauration ne l'ecrase pas : c'est
         toute la raison pour laquelle il est dans son propre fichier. */
      adminlog.ajoute({ acteur, action: 'restore', cible: filet, motif: motifR,
                        avant: `${apercu.actuel.joueurs} joueurs, ${apercu.actuel.duAuxJoueurs} dus`,
                        apres: `${apercu.fichier.joueurs} joueurs, ${apercu.fichier.duAuxJoueurs} dus`,
                        ip: qui(req) });
    } catch (e) {
      return repond(500, { remplace: false, error: 'could NOT snapshot the current state, so nothing was replaced: ' + e.message });
    }

    /* ---- 2) ON DETACHE TOUT LE MONDE AVANT DE REMPLACER, pas apres.
       Mesure faite : en fermant les sockets APRES, une manche encore en vol —
       une bille du pusher, une mise au Crash — appelait _p() sur un joueur que
       la restauration venait de retirer, et le ressuscitait. La fiche etait
       vide, donc sans un jeton dessus et jamais ecrite dans le fichier, mais
       un etat restaure qui contient un joueur absent de l'archive n'est plus
       l'archive. On coupe le lien d'abord : une socket sans adresse ne peut
       plus rien toucher. */
    let fermees = 0;
    for (const ws of clients) { try { ws.addr = null; ws.close(4001, 'state restored'); fermees++; } catch (e) {} }
    byAddr.clear();

    // ---- 3) on remplace pour de bon
    let r;
    try { r = game.remplace(etat); }
    catch (e) { return repond(400, { remplace: false, filet, error: e.message }); }
    /* Les portraits reviennent avec les comptes. Sans ca, une restauration sur
       un volume neuf rendait des fiches completes qui disaient « j'ai une
       photo » devant une adresse qui repondait 404. Elles repassent par le
       controle des octets : une archive est un fichier comme un autre. */
    let images = { poses: 0, refusees: 0 };
    if (etat.avatars) { try { images = avatars.importe(etat.avatars); } catch (e) {} }
    /* L'historique revient avec les comptes — mais jamais par-dessus celui
       d'un joueur qui en a deja un : voir journal.importe(). */
    let histoire = { poses: 0, gardes: 0 };
    if (etat.journal) { try { histoire = journal.importe(etat.journal); } catch (e) {} }
    /* Les tables en cours n'appartiennent a aucun des deux etats : elles ont
       ete ouvertes avec des soldes qui n'existent plus. On les vide. */
    try { poker.tables.clear(); } catch (e) {}
    /* `reconstruire` : les fragments sont relus AVANT state.json. Sans cette
       demande, le redemarrage suivant rendrait l'etat d'avant la restauration
       — les joueurs effacés reviendraient, avec leur solde. */
    store.save(game.serialize(), { force: qs.get('force') === '1', reconstruire: true });
    game.sales = new Set();          // tout vient d'etre ecrit

    console.warn(`[import] RESTAURATION : ${r.avant} → ${r.apres} joueurs, ` +
                 `du ${apercu.actuel.duAuxJoueurs} → ${apercu.fichier.duAuxJoueurs} $SWOGE, ` +
                 `${images.poses} photo(s) reposee(s)` +
                 (images.refusees ? `, ${images.refusees} refusee(s)` : '') +
                 `, ${histoire.poses} journal/journaux repose(s)` +
                 (histoire.gardes ? `, ${histoire.gardes} garde(s) intact(s)` : '') +
                 `, ${fermees} sockets fermees, filet : ${filet}`);
    tg.notify(`♻️ <b>State restored from a backup file</b>\n` +
              `Players: ${r.avant} → <b>${r.apres}</b>\n` +
              `Owed to players: ${fmtAmt(String(apercu.actuel.duAuxJoueurs))} → <b>${fmtAmt(String(apercu.fichier.duAuxJoueurs))} $SWOGE</b>\n` +
              `Everyone was disconnected and will reconnect.`);
    return repond(200, { remplace: true, ...apercu, joueurs: r, photos: images,
                         journaux: histoire, sessionsFermees: fermees,
                         filet, defaire: 'copy that file back over state.json and restart' });
  }

  if (path === '/burn') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    const qs = await donPost(req);
    const nonV = gardeEcriture(req, session, 'burn', qs.motif);
    if (nonV) return refusEcriture(res, nonV);
    const g = (k) => qs[k];
    try {
      const avant = game.brule ? ethers.utils.formatUnits(game.brule, cfg.DECIMALS) : '0';
      const r = game.enregistreBrulage(g('amount'), g('tx'));
      persistSoon();
      adminlog.ajoute({ acteur, action: 'burn', cible: String(g('tx') || ''),
                        avant, apres: r.total, motif: qs.motif, ip: qui(req) });
      const lien = `${cfg.EXPLORER.replace(/\/+$/, '')}/tx/${g('tx')}`;
      tg.notify(`🔥 <b>${fmtAmt(String(g('amount')))} $SWOGE burned forever</b>\n` +
                `Every withdrawal burns 1% — it leaves circulation for good.\n` +
                `Total burned: <b>${fmtAmt(r.total)} $SWOGE</b>\n` +
                `<a href="${lien}">view the transaction ↗</a>`);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, ...r }));
    } catch (e) {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  }
  /* ================= CREDITER UN JOUEUR =================
   *
   * RESERVE A L ADMIN, comme /repare et /burn : cette route cree des jetons
   * qui ne viennent d'aucun depot. L'enveloppe glissante vit dans le moteur —
   * c'est-a-dire dans l'etat sauvegarde — et pas ici : un plafond garde en
   * memoire du processus se remet a zero a chaque redeploiement, ce qui
   * revient a ne pas avoir de plafond.
   */
  if (path === '/credit/etat') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(game.enveloppeCredit(Date.now())));
  }
  /* ================== LES GALERIES DES SALLES A ECRAN ==================
   *
   * Le proprietaire pose lui-meme le titre, l'affiche et les deux versions
   * depuis son tableau de bord. Ce fichier ne connait aucune adresse : il
   * transporte ce qu'on lui donne, et `ajouteCinema` decide de ce qui est
   * acceptable — seulement http et https, parce que ces chaines finissent
   * dans un `iframe.src` sur la page de chaque joueur.
   *
   * ---- TROIS SALLES, LES MEMES TROIS ADRESSES ----
   *
   * Le cinema, la salle manga et la salle series passent par CES routes-ci, et
   * la salle est un champ. Trois jeux d'adresses — un par salle — auraient
   * pose trois chemins de controle : le jour ou l'on durcit l'un, on oublie
   * les deux autres, et il suffit de poser la seance dans la salle la moins
   * surveillee. Ici il n'y a qu'un chemin, et la salle n'est qu'une cle
   * VALIDEE CONTRE LA TABLE. Une cle inconnue est refusee et jamais rabattue
   * sur le cinema : une seance manga qui atterrirait dans le cinema parce que
   * la cle etait mal ecrite serait pire qu'un refus, personne ne comprendrait
   * pourquoi. Ajouter une quatrieme salle ne touche donc pas ce fichier.
   *
   * La galerie part ensuite a TOUT LE MONDE, tout de suite : sans ca, une
   * seance n'apparaitrait qu'a ceux qui rechargent, et le proprietaire
   * croirait l'avoir ratee.
   *
   * TROIS GESTES, UNE SEULE REPONSE. Lire, ajouter, modifier et retirer
   * rendent tous la LISTE RETENUE POUR CETTE SALLE — jamais ce qui a ete
   * envoye. C'est ce qui fait qu'une adresse refusee ne reste pas affichee
   * dans la case en ayant l'air enregistree : le panneau ne peint que ce que
   * le serveur a garde.
   *
   * La lecture est un GET sur la meme adresse, comme `/reglages` : un panneau
   * qui ne sait pas ce qui est deja a l'affiche ne peut pas montrer une
   * galerie, et une deuxieme adresse pour la meme chose est une adresse de
   * plus a garder authentifiee.
   */
  /* La salle arrive dans le corps en POST et dans l'adresse en GET. AUCUNE
     valeur par defaut : une salle absente est aussi inconnue qu'une salle mal
     ecrite, et les deux se refusent de la meme facon. Rend la cle retenue ou
     `null`. */
  const salleDe = (d) => Game.salleEcran(
    (d && d.salle) || new URLSearchParams(req.url.split('?')[1] || '').get('salle'));
  const salleRefusee = (res) => refusEcriture(res, 'unknown screen room - see SALLES_ECRAN');
  /* ---- LES CARTES DES JOUEURS, VUES DU PANNEAU ----
   *
   * Le proprietaire doit pouvoir les regarder : c'est ainsi qu'une belle carte
   * cesse d'etre le jouet de son auteur pour devenir un lieu du jeu. La route
   * est en LECTURE SEULE, et ce n'est pas une timidite — « personne d'autre ne
   * peut modifier » ne souffre pas d'exception, pas meme celle-la. Le jour ou
   * l'on voudra en promouvoir une, ce sera en la COPIANT vers un plan, ce qui
   * laisse l'original a son auteur.
   *
   * Sans `id`, la liste : de quoi parcourir. Avec, la carte entiere, son
   * dessin compris. Le contenu ne part jamais dans la liste — vingt-trois
   * cents cases par carte rendraient un panneau de cent cartes injouable. */
  if (path === '/admin/cartes') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    if (req.method !== 'GET') return refusEcriture(res, 'read only');
    const id = new URLSearchParams(req.url.split('?')[1] || '').get('id');
    res.writeHead(200, { 'content-type': 'application/json' });
    if (id) {
      const k = game.carte(id);
      if (!k) return res.end(JSON.stringify({ ok: false, error: 'carte inconnue' }));
      return res.end(JSON.stringify({ ok: true, carte: k }));
    }
    /* On ajoute l'AUTEUR, que la vitrine des joueurs ne porte pas : le panneau
       est le seul endroit ou savoir qui a dessine quoi a un sens. */
    return res.end(JSON.stringify({ ok: true, cartes: game.cartes.map((k) => ({
      id: k.id, nom: k.nom, cote: k.cote, mode: k.mode || 'plat',
      cases: k.cases.length + ((k.objets && k.objets.length) || 0),
      addr: k.addr, nomAuteur: (game.players.get(k.addr) && game.players.get(k.addr).name) || null,
      cree: k.cree, modifie: k.modifie,
    })).sort((a, b) => b.modifie - a.modifie) }));
  }
  if (path === '/admin/cinema') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    if (req.method !== 'POST') {
      const k = salleDe(null);
      if (!k) return salleRefusee(res);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, salle: k,
                                      seances: game.galerieCinema(k),
                                      max: cfg.CINEMA_MAX }));
    }
    const d = await donPost(req);
    const nonV = gardeEcriture(req, session, 'cinema', '');
    if (nonV) return refusEcriture(res, nonV);
    const k = salleDe(d);
    if (!k) return salleRefusee(res);
    /* La galerie pleine LEVE, et ce refus-la merite d'etre lu : « refusee »
       sur une adresse valable aurait envoye le proprietaire la recopier toute
       la soiree. */
    if (k === 'cinema' && !cfg.SWOGE_FLIX) return refusEcriture(res, 'SWOGE FLIX is closed (owner decision, 27 Sept 2026) — SWOGE_FLIX=1 reopens it');
    let c = null;
    try { c = game.ajouteCinema(k, d); }
    catch (e) { return refusEcriture(res, e.message); }
    /* LA SALLE EST DANS LA TRACE. Avec une seule galerie, « qui a retire la
       seance de samedi » se repondait par le titre. Avec trois, le titre ne
       suffit plus : deux salles peuvent annoncer le meme film, et la ligne ne
       dirait pas laquelle a bouge. */
    adminlog.ajoute({ acteur, action: 'cinema', cible: k + ' : ' + ((c && c.titre) || '(refusee)'),
                      motif: '', ip: qui(req) });
    persist();
    diffuseSalles();
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, salle: k, ajoutee: c,
                                    seances: game.galerieCinema(k),
                                    max: cfg.CINEMA_MAX }));
  }
  /* Retirer une seance : meme authentification, meme garde d'ecriture, meme
     journal, meme sauvegarde et meme diffusion que l'ajout. Une adresse a part
     plutot qu'un champ « retire » dans l'ajout : deux gestes qui ne font pas
     la meme chose se lisent mieux au journal admin sous deux noms, et le jour
     ou l'on cherche « qui a retire la seance de samedi », c'est cette ligne-la
     qu'on cherche. */
  if (path === '/admin/cinema/retire') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    const d = await donPost(req);
    const nonV = gardeEcriture(req, session, 'cinema', '');
    if (nonV) return refusEcriture(res, nonV);
    const k = salleDe(d);
    if (!k) return salleRefusee(res);
    /* Le titre est lu AVANT le retrait : apres, il n'existe plus, et le
       journal admin n'aurait garde qu'un numero de rang que personne ne peut
       relire six mois plus tard. */
    const avant = game.galerieCinema(k)[Number(d && d.i)];
    const fait = game.retireCinema(k, d && d.i);
    if (!fait) return refusEcriture(res, 'no show at that place');
    adminlog.ajoute({ acteur, action: 'cinema-retire',
                      cible: k + ' : ' + ((avant && avant.titre) || '(inconnue)'),
                      motif: '', ip: qui(req) });
    persist();
    diffuseSalles();
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, salle: k,
                                    seances: game.galerieCinema(k),
                                    max: cfg.CINEMA_MAX }));
  }
  /* Modifier une seance en place. Meme authentification, meme garde
     d'ecriture, meme journal, meme sauvegarde, meme diffusion — et surtout
     MEME VALIDATION que l'ajout, puisque `modifieCinema` passe par la meme
     fonction de nettoyage, pour les trois salles. Une modification qui aurait
     son propre chemin de controle serait une porte derobee : il aurait suffi
     de poser une seance valable, puis de la modifier, pour glisser n'importe
     quelle adresse dans l'iframe de chaque joueur.

     Une adresse a part plutot qu'un champ dans l'ajout : au journal admin,
     « qui a change le lien de samedi » et « qui a ajoute samedi » sont deux
     questions differentes, et deux noms d'action les separent. Le titre
     d'AVANT part au journal a cote du nouveau — sans lui, la ligne dirait
     qu'on a pose un titre sans dire lequel il remplace. */
  if (path === '/admin/cinema/modifie') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    const d = await donPost(req);
    const nonV = gardeEcriture(req, session, 'cinema', '');
    if (nonV) return refusEcriture(res, nonV);
    const k = salleDe(d);
    if (!k) return salleRefusee(res);
    const avant = game.galerieCinema(k)[Number(d && d.i)];
    if (!avant) return refusEcriture(res, 'no show at that place');
    const c = game.modifieCinema(k, d && d.i, d);
    /* `null` ici ne veut pas dire « rang introuvable » — on vient de verifier
       le rang. Il veut dire que ce qu'on a envoye ne fait pas une seance :
       pas de titre, ou aucune version valable. On le DIT, sinon le
       proprietaire voit son formulaire se vider et croit avoir enregistre. */
    if (!c) return refusEcriture(res, 'a show needs a title and at least one http(s) link');
    adminlog.ajoute({ acteur, action: 'cinema-modifie',
                      cible: k + ' : ' + c.titre + (avant.titre === c.titre ? '' : ' (etait ' + avant.titre + ')'),
                      motif: '', ip: qui(req) });
    persist();
    diffuseSalles();
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, salle: k, modifiee: c,
                                    seances: game.galerieCinema(k),
                                    max: cfg.CINEMA_MAX }));
  }

  if (path === '/credit') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    const d = await donPost(req);
    /* Le motif du credit s'appelait deja `note` et partait au journal du
       joueur. On garde ce nom cote appelant et on le passe AUSSI au journal
       admin : un seul motif saisi, deux endroits qui le portent. */
    const motif = d.motif || d.note || '';
    const nonV = gardeEcriture(req, session, 'credit', motif);
    if (nonV) return refusEcriture(res, nonV);
    try {
      const cible0 = game.trouveJoueur(d.joueur);
      const avant = cible0 ? game.balanceStr(cible0) : null;
      const r = game.crediteJoueur(d.joueur, d.montant, Date.now(), motif);
      adminlog.ajoute({ acteur, action: 'credit', cible: r.addr, motif,
                        avant, apres: r.solde, ip: qui(req) });
      persist();                       // tout de suite : c'est de l'argent
      /* Le joueur voit son solde bouger SANS RECHARGER. Sans ca, il decouvre
         le credit au prochain rafraichissement — ou l'annonce arrive avant
         l'argent, ce qui est pire que l'inverse. */
      toAddr(r.addr, { type: 'balance', balance: r.solde });
      console.log(`[credit] ${r.addr} +${r.montant} $SWOGE ` +
                  `(reste ${r.enveloppe.reste} sur ${r.enveloppe.max})`);
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, ...r }));
    } catch (e) {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  }
  if (path === '/avatar-remove') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    const qs = await donPost(req);
    const nonV = gardeEcriture(req, session, 'avatarRetire', qs.motif);
    if (nonV) return refusEcriture(res, nonV);
    const a = String(qs.addr || '').toLowerCase();
    const fait = avatars.supprime(a);
    if (fait) adminlog.ajoute({ acteur, action: 'avatarRetire', cible: a,
                                motif: qs.motif, avant: 'photo', apres: 'aucune', ip: qui(req) });
    if (fait) { const p = game.players.get(a); if (p) p.photo = false; persistSoon(); }
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ removed: fait }));
  }
  if (path === '/players') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    const qs = new URLSearchParams(req.url.split('?')[1] || '');
    let rows = game.playersReport();
    const q = String(qs.get('q') || '').trim().toLowerCase();
    if (q) rows = rows.filter((r) => r.address.includes(q) || (r.name || '').toLowerCase().includes(q) || String(r.tgId || '') === q);
    const limit = Math.min(1000, Math.max(1, parseInt(qs.get('limit') || '200', 10) || 200));
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ count: rows.length, players: rows.slice(0, limit) }, null, 2));
  }
  // Owner solvency view: how much is in the vault, how much is owed to players,
  // and the SURPLUS you can safely ownerWithdraw without touching player funds.
  /* Regler un match, et rembourser un match. RESERVE A L ADMIN : ces deux
     routes deplacent de l'argent chez des joueurs, et la seconde le rend a
     tout le monde. Elles ne sont jamais accessibles depuis une page. */
  /* Tous les paris, cherchables. C'est le pendant de l'identifiant affiche au
     joueur : quand quelqu'un ecrit « mon pari b41-mfx2 n'a pas ete paye », on
     le retrouve en une recherche au lieu de fouiller un fichier. La recherche
     porte sur l'identifiant du pari, celui du match, l'adresse et le nom. */
  /* Ce qui ATTEND un resultat. C'est la seule liste du panneau qui demande une
     action : tant qu'elle n'est pas vide, des joueurs attendent d'etre payes. */
  /* ==================== LE CALENDRIER, EN LECTURE ET SANS COMPTE ====================
   *
   * ---- POURQUOI UNE ROUTE, ALORS QUE LA SOCKET LE PORTE DEJA ----
   *
   * La page d'accueil montrait quatre rencontres ECRITES A LA MAIN, cotes
   * comprises. Elles ont ete jouees le 15 aout : la page annoncait donc des
   * matchs finis, a des prix qui n'existent plus, et le premier clic menait
   * ailleurs. C'est la seule sorte de mensonge qu'un visiteur verifie en un
   * geste, et il le verifie toujours.
   *
   * Elle ne peut pas ouvrir de socket pour autant : la socket exige un compte
   * signe, et l'on ne demande pas a quelqu'un de se connecter pour LIRE une
   * affiche. D'ou cette route.
   *
   * ---- PUBLIQUE, ET ELLE DOIT L'ETRE ----
   *
   * Elle ne rend rien que la page de paris ne montre deja au premier venu :
   * des rencontres, des heures, des cotes. Ce qu'elle ne rend PAS est ce qui
   * regarde la maison — l'engagement pris sur chaque issue et la place qui
   * reste. `parisOuverts` les ajoute pour le joueur connecte ; on passe donc
   * par `paris.vue`, qui ne les a jamais portes.
   *
   * ---- ET ELLE SE GARDE UNE MINUTE ----
   *
   * Un calendrier change quand l'import tourne, c'est-a-dire une fois par
   * jour. Soixante secondes de cache suffisent a ce qu'une affluence sur la
   * page d'accueil ne se transforme pas en affluence ici.
   */
  /* ==================== LES CHIFFRES DE LA VITRINE ====================
   *
   * Publique, et pour la meme raison que le calendrier : la page d'accueil ne
   * peut pas ouvrir de socket — celle-ci exige un compte signe — et l'on ne
   * demande pas a quelqu'un de se connecter pour lire une affiche.
   *
   * Elle remplace des chiffres de MAQUETTE, ecrits en dur dans la page :
   * « 128K+ joueurs », « $24.8M+ joues ». Un site qui annonce un volume
   * invente le fait verifier.
   *
   * Ce qu'elle ne rend PAS : rien par joueur, aucune adresse. Des totaux, et
   * le detail reste derriere la porte du panneau.
   */
  /* ---- SWOGE TV : CE QUE LES JOUEURS REGARDENT, TOUS ENSEMBLE ----
   *
   * Le panneau de la tele classait « le plus regarde » sur l appareil seul :
   * un compteur par navigateur, dans localStorage. Ici le compteur est
   * commun. Une chaine n est comptee que quand le lecteur a VU l image
   * (`tv.html` le dit au panneau, qui le dit ici) : une chaine qu on ouvre et
   * qui ne repond pas ne monte pas.
   * Rien par joueur, aucune adresse : un identifiant de chaine et un nombre.
   * Le fichier vit sur le volume, comme le reste de l etat. Un compteur
   * borne : un seul identifiant par appel, 64 caracteres au plus, et la
   * table ne grandit pas au-dela de mille chaines — la liste en a 285. */
  if (path === '/tv/vues') {
    const fichierTv = require('path').join(cfg.DATA_DIR, 'tv_vues.json');
    let vues = {};
    try { vues = JSON.parse(fs.readFileSync(fichierTv, 'utf8')) || {}; } catch (e) {}
    if (req.method === 'POST') {
      const d = await donPost(req);
      const id = String((d && d.id) || '').slice(0, 64);
      if (!/^[A-Za-z0-9._-]{2,64}$/.test(id)) { res.writeHead(400); return res.end('{"error":"channel id"}'); }
      if (!(id in vues) && Object.keys(vues).length >= 1000) { res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); return res.end('{"ok":false,"pourquoi":"table pleine"}'); }
      vues[id] = (Number(vues[id]) || 0) + 1;
      try { fs.writeFileSync(fichierTv, JSON.stringify(vues)); } catch (e) {}
      res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      return res.end(JSON.stringify({ ok: true, vues: vues[id] }));
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type' });
      return res.end();
    }
    /* Les cinquante plus vues, du plus au moins : c est tout ce que le panneau lit. */
    const haut = Object.entries(vues).sort((a, b) => b[1] - a[1]).slice(0, 50);
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'cache-control': 'public, max-age=60' });
    return res.end(JSON.stringify({ vues: Object.fromEntries(haut) }));
  }

  /* ---- LE POST QUOTIDIEN SUR X : ce qu il a fait, et son image ----
     Le journal sans rien de secret, et l image du jour servie depuis le
     volume — c est elle que le Telegram montre, et que l on peut relire. */
  if (path === '/x/derniere') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(xPost.derniere()));
  }
  if (path.startsWith('/x/image/')) {
    const jour = path.slice('/x/image/'.length).replace(/\.png$/, '');
    if (!/^[0-9A-Za-z_-]{1,40}$/.test(jour)) { res.writeHead(404); return res.end(); }
    let png = null;
    try { png = fs.readFileSync(require('path').join(xPost.DOSSIER_IMAGES(), jour + '.png')); } catch (e) { /* pas d image ce jour-la */ }
    if (!png) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400', 'content-length': png.length });
    return res.end(png);
  }

  /* Les images des annonces de communaute (communaute.js) : une par genre,
     generees une fois, sur le volume. Meme garde de nom que /x/image. */
  if (path.startsWith('/communaute/image/')) {
    const png = require('./communaute').litImage(path.slice('/communaute/image/'.length).replace(/\.png$/, ''));
    if (!png) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400', 'content-length': png.length });
    return res.end(png);
  }

  /* Reposter le jour meme apres une cle ou une permission corrigee : le
     journal avait abandonne la journee au troisieme refus. Administrateur
     seulement, en POST, comme l import. */
  if (path === '/x/publie') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
    /* Sans corps : reprend le creneau en cours. Avec { nom, sujet, prompt } :
       un post special, sur ce sujet, avec sa propre image. */
    const d = await donPost(req);
    const signale = (p) => tg.notifyPhoto(p.image, p.texte + '\n' + p.url);
    let r;
    if (d && d.sujet) r = await xPost.tache({ signale, special: { nom: String(d.nom || 'special').slice(0, 24), sujet: String(d.sujet).slice(0, 400), prompt: d.prompt ? String(d.prompt).slice(0, 600) : undefined } });
    else { xPost.reprend(); r = await xPost.tache({ force: true, signale }); }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(r));
  }

  /* ---- STUDIO : RETROUVER UNE REPONSE APRES UN RECHARGEMENT ----
     Par l'adresse de la SESSION et l'identifiant tire par la page : personne
     d'autre ne la lit. Voir reprises.js. */
  if (path.startsWith('/studio/reprise/')) {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, OPTIONS',
                   'access-control-allow-headers': 'authorization' };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    const jeton = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const addr = jeton ? sessionJoueur.lire(game.sessionSecret, jeton) : null;
    if (!addr) return json(401, { ok: false, raison: 'sign in with your wallet first' });
    const v = reprises.lit(addr, decodeURIComponent(path.slice('/studio/reprise/'.length)));
    if (!v) return json(404, { ok: false, status: 'unknown', raison: 'this answer is no longer on the server' });
    return json(200, Object.assign({}, v, { ok: v.status !== 'failed' ? true : false }));
  }

  /* ---- STUDIO : IMAGES ET VIDEOS (Grok Imagine) ----
     Meme regle que le chat : la session dit QUI paie (jamais le corps), le
     serveur reserve, facture le cout reel rendu par xAI, rend le reste. Une
     video se lance ici et se lit ici, par son proprietaire seulement. */
  /* Une image generee, rangee chez nous : nom aleatoire de 48 caracteres,
     rien d'autre ne sort du dossier. Publique par son nom, comme un lien. */
  if (path.startsWith(studioFichiers.PREFIXE)) {
    const f = studioFichiers.lit(path.slice(studioFichiers.PREFIXE.length));
    if (!f) { res.writeHead(404, { 'access-control-allow-origin': '*' }); return res.end(); }
    res.writeHead(200, { 'content-type': f.type, 'content-length': f.octets.length, 'access-control-allow-origin': '*',
                         'cache-control': 'public, max-age=604800, immutable' });
    return res.end(f.octets);
  }
  /* ---- STUDIO : SERIES ET PUBS ----
     Une production (ses personnages ou son produit, leurs images, leurs voix)
     appartient a l'adresse de la SESSION ; chaque scene est une video ordinaire
     (meme reserve, meme cout reel, tout rendu si elle echoue), lancee avec les
     MEMES references dans le MEME ordre. Les images sont publiques par leur nom
     (48 hexa) : xAI doit pouvoir les lire. */
  if (path.startsWith(studioProductionMod.IMAGE_PREFIXE)) {
    const f = studioProduction.litImage(path.slice(studioProductionMod.IMAGE_PREFIXE.length));
    if (!f) { res.writeHead(404, { 'access-control-allow-origin': '*' }); return res.end(); }
    res.writeHead(200, { 'content-type': f.type, 'content-length': f.octets.length, 'access-control-allow-origin': '*',
                         'cache-control': 'public, max-age=604800, immutable' });
    return res.end(f.octets);
  }
  if (path === '/studio/production' || path.startsWith('/studio/production/')) {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
                   'access-control-allow-headers': 'content-type, authorization' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    const jeton = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const addr = jeton ? sessionJoueur.lire(game.sessionSecret, jeton) : null;
    if (!addr) return json(401, { ok: false, raison: 'sign in with your wallet first' });
    const P = studioProductionMod, S = studioProduction;
    const vuePublique = (p) => p && Object.assign({}, p, { scenes: (p.scenes || []).slice(-P.SCENES_MAX) });
    /* Les scenes en cours : leur video est-elle finie ? (la memoire des videos garde une heure) */
    const rafraichit = (p) => {
      for (const sc of (p.scenes || [])) {
        if (sc.statut !== 'pending' || !sc.video) continue;
        const v = studioMedia.etatVideo(sc.video, addr);
        if (v.ok && v.status !== 'pending') S.noteScene(addr, p.id, { id: sc.id, statut: v.status, url: v.url || null, factureSwoge: v.factureSwoge, raison: v.raison || null });
        else if (!v.ok) S.noteScene(addr, p.id, { id: sc.id, statut: 'unknown', raison: 'the server restarted before this scene finished' });
      }
      return S.une(addr, p.id);
    };
    const m = /^\/studio\/production\/([0-9a-f]{16})(\/scene|\/imagine)?$/.exec(path);
    if (path === '/studio/production' && req.method === 'GET') {
      return json(200, { ok: true, productions: S.liste(addr).map(rafraichit).map(vuePublique),
        voix: studioMedia.VOIX.filter((v) => studioMedia.voixPermises().includes(v.id)), modes: P.MODES,
        personnagesMax: P.PERSONNAGES_MAX, productionsMax: P.PRODUCTIONS_MAX, scenesMax: P.SCENES_MAX,
        durees: studioMedia.DUREES, swoge: SITE_URL + studioComprend.REFERENCE_CHEMIN });
    }
    if (req.method === 'DELETE' && m && !m[2]) {
      const r = S.supprime(addr, m[1]);
      return json(r.ok ? 200 : r.code, r);
    }
    if (req.method !== 'POST') return json(405, { ok: false, raison: 'GET, POST or DELETE' });
    let q;
    try { q = JSON.parse((await corps(req, 20 * 1024 * 1024)).toString('utf8') || '{}'); }
    catch (e) { return json(400, { ok: false, raison: 'unreadable request (each image must stay under 6 MB)' }); }
    if (path === '/studio/production' || (m && !m[2])) {
      /* creer, ou remplacer (les scenes restent) : valider puis poser, sans rien attendre entre les deux */
      const v = P.valide(q.production, { image: S.outilImage(addr, (x) => studioMedia.imageJointe(x)), voixOk: (x) => studioMedia.voixPermises().includes(x) });
      if (v.erreur) { S.menage(addr); return json(400, { ok: false, raison: v.erreur }); }
      const r = S.pose(addr, v, m ? m[1] : null);
      if (!r.ok) S.menage(addr);
      return json(r.ok ? 200 : r.code, r.ok ? { ok: true, production: vuePublique(r.production) } : r);
    }
    /* ---- LE BOUTON MAGIQUE (studio_imagine.js) : une scene proposee, rien de filme ----
       Les images lues sont celles de la production DE CETTE SESSION (S.une(addr)),
       ou la reference officielle de SWOGE : jamais une image designee par le message. */
    if (m && m[2] === '/imagine') {
      const prod = S.une(addr, m[1]);
      if (!prod) return json(404, { ok: false, raison: 'unknown production' });
      const refs = (prod.mode === 'pub' ? [prod.produit && prod.produit.image, prod.produit && prod.produit.presentateur]
        : (prod.personnages || []).map((c) => c.image)).filter(Boolean).slice(0, 3);
      const images = [];
      for (const x of refs) {
        if (x === P.SWOGE) images.push(await studioComprend.referenceSwoge({ site: SITE_URL }));
        else if (String(x).startsWith(P.IMAGE_PREFIXE)) {
          const f = S.litImage(String(x).slice(P.IMAGE_PREFIXE.length));
          images.push(f ? 'data:' + f.type + ';base64,' + f.octets.toString('base64') : null);
        } else images.push(null);
      }
      if (!studioImagineV) studioImagineV = require('./studio_imagine').cree({ client: chatActif('anthropic') ? clientComprend() : null });
      const r = await studioImagineV.imagine({ addr, prod, texte: q.texte, images, histoire: (prod.scenes || []).map((x) => x.texte).filter(Boolean).slice(-3) });
      return json(r.ok ? 200 : r.code, r.ok ? { ok: true, texte: r.texte, restant: r.restant } : r);
    }
    /* une scene : la video, avec les references de la production */
    if (!m || !m[2]) return json(404, { ok: false, raison: 'unknown route' });
    if (!studioXai.actif()) return json(503, { ok: false, raison: 'Video is not switched on yet (Grok Imagine).' });
    const prod = S.une(addr, m[1]);
    if (!prod) return json(404, { ok: false, raison: 'unknown production' });
    if ((prod.scenes || []).length >= P.SCENES_MAX) return json(400, { ok: false, raison: 'this production has ' + P.SCENES_MAX + ' scenes — start a new one' });
    const duree = studioMedia.DUREES.includes(Number(q.duree)) ? Number(q.duree) : studioMedia.DUREES[studioMedia.DUREES.length - 1];
    /* La suite : la derniere scene de la production (son texte), et la camera choisie. */
    const derniere = (prod.scenes || []).filter((x) => x && x.texte).slice(-1)[0];
    /* La suite : la derniere image de la scene d'avant devient la premiere de
       celle-ci (seulement une scene finie, sur une video des fournisseurs). */
    const faite = q.suite === false ? null : (prod.scenes || []).filter((x) => x && x.statut === 'done' && x.url).slice(-1)[0];
    const debut = faite ? await derniereImage.derniere(faite.url) : null;
    const sc = P.scene(prod, q.texte, duree, { camera: q.camera, precedente: q.suite === false ? '' : (derniere && derniere.texte), debut: !!debut });
    if (sc.erreur) return json(400, { ok: false, raison: sc.erreur });
    const deps = Object.assign(depsMedia(), {
      referenceOk: (x) => x === P.SWOGE || (String(x).startsWith(P.IMAGE_PREFIXE) && !!S.litImage(String(x).slice(P.IMAGE_PREFIXE.length))),
      urlReference: (x) => (x === P.SWOGE ? SITE_URL + studioComprend.REFERENCE_CHEMIN : MOI_URL + x),
    });
    let r;
    try {
      r = await studioMedia.lanceVideo({ addr, prompt: sc.prompt, duree, resolution: q.resolution, format: prod.format, references: sc.references, voix: sc.voix, debut }, deps);
    } catch (e) {
      console.error('[production] ' + (e && e.stack || e));
      r = { ok: false, code: 500, raison: 'server error — you were not charged' };
    }
    if (!r.ok) return json(r.code || 500, r);
    const idScene = require('crypto').randomBytes(6).toString('hex');
    S.noteScene(addr, prod.id, { id: idScene, texte: sc.texte, camera: sc.camera, suite: !!debut, video: r.id, statut: 'pending', duree, t: Date.now() });
    return json(200, Object.assign({}, r, { scene: idScene, production: prod.id }));
  }
  /* ---- STUDIO : ESSAI DE MONTAGE (xAI video edits), PROPRIETAIRE SEUL ----
     Un clip court restyle (anime -> prise reelle, ou l'inverse) pour mesurer
     avant de batir. AUCUN debit de $SWOGE : c'est la mesure du proprietaire,
     sur la cle xAI de la maison ; la depense est bornee par le plafond du
     module (ESSAI_MONTAGE_PAR_JOUR essais de 8,7 s au plus, par jour). */
  /* Le clip d'un essai EN COURS : public par son nom (48 hexa), xAI doit le
     lire ; avant tout controle de session. Efface des que l'essai finit. */
  if (path.startsWith(essaiMontageMod.VIDEO_PREFIXE)) {
    const f = (req.method === 'GET' || req.method === 'HEAD') ? essaiMontage.fichier(path.slice(essaiMontageMod.VIDEO_PREFIXE.length)) : null;
    if (!f) { res.writeHead(404, { 'access-control-allow-origin': '*', 'cache-control': 'no-store' }); return res.end(); }
    res.writeHead(200, { 'content-type': f.type, 'content-length': f.octets.length, 'access-control-allow-origin': '*',
                         'cache-control': 'no-store' });
    return res.end(req.method === 'HEAD' ? undefined : f.octets);
  }
  /* Le clip d'une edition Kling O1 EN COURS : public par son nom (48 hexa),
     Kling doit le lire ; avant tout controle de session. Efface a la fin. */
  if (path.startsWith(klingEditionMod.VIDEO_PREFIXE)) {
    const f = (req.method === 'GET' || req.method === 'HEAD') ? klingEdition.fichier(path.slice(klingEditionMod.VIDEO_PREFIXE.length)) : null;
    if (!f) { res.writeHead(404, { 'access-control-allow-origin': '*', 'cache-control': 'no-store' }); return res.end(); }
    res.writeHead(200, { 'content-type': f.type, 'content-length': f.octets.length, 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
    return res.end(req.method === 'HEAD' ? undefined : f.octets);
  }
  /* Un morceau d'une video entiere EN COURS chez Kling : public par son nom
     (48 hexa), Kling doit le lire ; efface des que Kling a rendu le sien. */
  if (path.startsWith(klingEntierMod.VIDEO_PREFIXE)) {
    const f = (req.method === 'GET' || req.method === 'HEAD') ? klingEntier.fichier(path.slice(klingEntierMod.VIDEO_PREFIXE.length)) : null;
    if (!f) { res.writeHead(404, { 'access-control-allow-origin': '*', 'cache-control': 'no-store' }); return res.end(); }
    res.writeHead(200, { 'content-type': f.type, 'content-length': f.octets.length, 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
    return res.end(req.method === 'HEAD' ? undefined : f.octets);
  }
  /* Un morceau d'une video SWOGE Swap EN COURS chez Kling : public par son nom (48 hexa),
     Kling doit le lire ; efface des que Kling a rendu le sien. */
  if (path.startsWith(swapMod.VIDEO_PREFIXE)) {
    const f = (req.method === 'GET' || req.method === 'HEAD') ? swap.fichier(path.slice(swapMod.VIDEO_PREFIXE.length)) : null;
    if (!f) { res.writeHead(404, { 'access-control-allow-origin': '*', 'cache-control': 'no-store' }); return res.end(); }
    res.writeHead(200, { 'content-type': f.type, 'content-length': f.octets.length, 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
    return res.end(req.method === 'HEAD' ? undefined : f.octets);
  }
  /* ---- SWOGE SWAP (swap.js) : POUR TOUTE SESSION, PAS SEULEMENT LE PROPRIETAIRE ----
   * GET /studio/swap : les personnages, les cibles, les bornes, le prix par seconde (sans
   * session : tout sauf la passe) ; POST /studio/swap : le corps BRUT (video/mp4), avec
   * l'en-tete x-swap-rights: yes (la case cochee) — refuse AVANT de lire le corps sans elle,
   * sans session, ou au-dela de la taille annoncee. Puis GET /studio/swap/<id> (l'etat ; avance
   * le suivi), POST …/<id>/lance { personnage, cible, confirmeUsd } (images et prompt sont
   * transmis au moteur pour y etre REFUSES), …/<id>/reessaie/<n> (une fois, gratuit),
   * …/<id>/termine, …/<id>/abandonne, GET …/<id>/video (le resultat, avec la session qui l'a
   * lance, jamais par une adresse publique). Chaque geste n'agit que pour l'adresse de la SESSION.
   * Depuis le 15/10 : POST /studio/swap/image (la porte des images du joueur), et …/lance accepte
   * { images: [sha256 d'images ACCEPTEES], prompt (600 signes, cite), resolution 720p|1080p }. */
  if (path === '/studio/swap' || path.startsWith('/studio/swap/')) {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS',
                   'access-control-allow-headers': 'content-type, authorization, x-swap-rights' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    const jeton = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const addr = jeton ? sessionJoueur.lire(game.sessionSecret, jeton) : null;
    if (path === '/studio/swap' && req.method === 'GET') return json(200, Object.assign({ ok: true, connecte: !!addr }, swap.vue(addr || null), addr ? {} : { passe: null }));
    if (!addr) { if (req.method === 'POST') res.setHeader('connection', 'close'); return json(401, { ok: false, raison: 'sign in with your wallet first' }); }
    if (path === '/studio/swap') {
      if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
      const droits = String(req.headers['x-swap-rights'] || '').trim().toLowerCase() === 'yes';
      if (!kling.actif()) { res.setHeader('connection', 'close'); return json(503, { ok: false, raison: 'SWOGE Swap is not open yet' }); }
      /* ?mode=anime (SWOGE Swap v2, studio.html) : la video sera ANIMEE depuis un apercu fait ici */
      const mode = new URLSearchParams(req.url.split('?')[1] || '').get('mode');
      if (mode != null && mode !== 'anime') { res.setHeader('connection', 'close'); return json(400, { ok: false, raison: 'unknown mode' }); }
      let r;
      try { r = await swap.cree(addr, req, req.headers['content-length'], mode === 'anime' ? { droits, anime: true } : { droits }); }
      catch (e) { console.error('[swap] ' + (e && e.stack || e)); r = { ok: false, code: 500, raison: 'server error' }; }
      if (!r.ok) res.setHeader('connection', 'close');   /* le corps n'a peut-etre pas ete lu */
      return json(r.ok ? 200 : (r.code || 500), r);
    }
    /* POST /studio/swap/image (15/10/2026) : UNE image du joueur, corps BRUT (image/jpeg|png|webp),
       6 Mo au plus (refuse sur la taille annoncee avant de lire), jugee par la porte de swap_garde.js
       AVANT tout paiement. Rend { ok, id (sha256), accepte } ou le refus a montrer tel quel. */
    if (path === '/studio/swap/image') {
      if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
      const max = require('./swap_garde').OCTETS_MAX;
      if (Number(req.headers['content-length']) > max) { res.setHeader('connection', 'close'); return json(413, { ok: false, raison: 'the image is ' + (Number(req.headers['content-length']) / 1048576).toFixed(1) + ' MB — 6 MB max' }); }
      let b;
      try { b = await corps(req, max); }
      catch (e) { res.setHeader('connection', 'close'); return json(413, { ok: false, raison: 'the image is larger than 6 MB' }); }
      let r;
      try { r = await swap.verifieImage(addr, b); }
      catch (e) { console.error('[swap] image ' + (e && e.stack || e)); r = { ok: false, code: 503, raison: require('./swap_garde').MSG_ECHEC }; }
      return json(r.ok ? 200 : (r.code || 500), r);
    }
    const sm = /^\/studio\/swap\/([0-9a-f]{24})(?:\/(lance|reessaie|termine|abandonne|video|apercu)(?:\/(\d{1,3}))?)?$/.exec(path);
    if (!sm) return json(404, { ok: false, raison: 'unknown' });
    const [, sid, geste, num] = sm;
    /* v2 : l'apercu (swap_apercu.js). GET …/apercu : l'etat ; GET …/apercu/<k> : l'image, avec la
       session seulement ; POST …/apercu { personnage | image (sha256 accepte), cible, qui? } : une
       image de plus, payee au credit (reserve avant OpenAI, rendue a un echec). */
    if (geste === 'apercu') {
      if (req.method === 'GET' && num != null) {
        const f = swap.apercuFichier(sid, addr, num);
        if (!f) return json(404, { ok: false, raison: 'unknown picture' });
        res.writeHead(200, Object.assign({ 'content-type': f.type, 'content-length': f.octets.length, 'cache-control': 'no-store, private' }, cors));
        return res.end(f.octets);
      }
      if (req.method === 'GET') return json(200, swap.apercuEtat(sid, addr));
      if (req.method !== 'POST' || num != null) return json(405, { ok: false, raison: 'POST only' });
      let q;
      try { q = JSON.parse((await corps(req, 4096)).toString('utf8') || '{}'); }
      catch (e) { return json(413, { ok: false, raison: 'unreadable or too large request' }); }
      if (!q || typeof q !== 'object') q = {};
      let r;
      try { r = await swap.apercu(sid, addr, { personnage: q.personnage, image: q.image, cible: q.cible, qui: q.qui }); }
      catch (e) { console.error('[swap] apercu ' + (e && e.stack || e)); r = { ok: false, code: 500, raison: 'server error' }; }
      return json(r.ok ? 200 : (r.code || 500), r);
    }
    if (!geste && req.method === 'GET') { swap.tour().catch(() => {}); const r = swap.etat(sid, addr); return json(r.ok ? 200 : r.code, r); }
    if (geste === 'video' && req.method === 'GET') {
      const f = swap.resultat(sid, addr);
      if (!f) return json(404, { ok: false, raison: 'no result for this video' });
      res.writeHead(200, Object.assign({ 'content-type': 'video/mp4', 'content-length': f.taille, 'cache-control': 'no-store, private',
        'content-disposition': 'inline; filename="' + f.nom + '"' }, cors));
      return require('fs').createReadStream(f.chemin).pipe(res);
    }
    if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
    let r;
    try {
      if (geste === 'lance') {
        let q;
        try { q = JSON.parse((await corps(req, 64 * 1024)).toString('utf8') || '{}'); }
        catch (e) { return json(413, { ok: false, raison: 'unreadable or too large request' }); }
        if (!q || typeof q !== 'object') q = {};
        r = await swap.lance(sid, addr, { personnage: q.personnage, cible: q.cible, confirmeUsd: q.confirmeUsd, images: q.images, prompt: q.prompt, resolution: q.resolution, apercu: q.apercu, still: q.still });
      } else if (geste === 'reessaie' && num != null) r = await swap.relance(sid, addr, num);
      else if (geste === 'termine') r = swap.termine(sid, addr);
      else if (geste === 'abandonne') r = swap.abandonne(sid, addr);
      else r = { ok: false, code: 404, raison: 'unknown' };
    } catch (e) { console.error('[swap] ' + (e && e.stack || e)); r = { ok: false, code: 500, raison: 'server error' }; }
    return json(r.ok ? 200 : (r.code || 500), r);
  }
  /* Les entrees d'un remplacement Wan EN COURS (clip 16 i/s, image fournie) :
     publiques par leur nom (48 hexa), fal doit les lire ; effacees a la fin. */
  if (path.startsWith(wanMod.VIDEO_PREFIXE)) {
    const f = (req.method === 'GET' || req.method === 'HEAD') ? wan.fichier(path.slice(wanMod.VIDEO_PREFIXE.length)) : null;
    if (!f) { res.writeHead(404, { 'access-control-allow-origin': '*', 'cache-control': 'no-store' }); return res.end(); }
    res.writeHead(200, { 'content-type': f.type, 'content-length': f.octets.length, 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
    return res.end(req.method === 'HEAD' ? undefined : f.octets);
  }
  /* ---- KLING, ESSAI PROPRIETAIRE (27/09/2026) ----
   * Comme l'essai de restylage : session signee, AI_OWNER reverifie a chaque geste,
   * aucun debit (c'est le compte Kling du proprietaire qui paie), chaque essai
   * journalise avec son estimation d'apres la grille officielle, pour mesurer
   * qualite, attente et cout avant de rien proposer aux joueurs. */
  /* ---- LES ANNONCES (annonces.js) : l'etat, et « publier maintenant » — proprietaire seulement. ---- */
  if (path === '/studio/annonces') {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type, authorization' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    const jeton = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const addr = jeton ? sessionJoueur.lire(game.sessionSecret, jeton) : null;
    if (!addr) return json(401, { ok: false, raison: 'sign in with your wallet first' });
    if (!proprietaireIA(addr)) return json(403, { ok: false, raison: 'owner only (AI_OWNER on the server)' });
    if (req.method === 'POST') { annonces.releve(); const r = await annonces.tour({ maintenant: true }); return json(200, { ok: true, resultat: r, etat: annonces.etat() }); }
    return json(200, Object.assign({ ok: true }, annonces.etat()));
  }
  if (path === '/studio/kling' || path.startsWith('/studio/kling/')) {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS',
                   'access-control-allow-headers': 'content-type, authorization' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    const jeton = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const addr = jeton ? sessionJoueur.lire(game.sessionSecret, jeton) : null;
    if (!addr) return json(401, { ok: false, raison: 'sign in with your wallet first' });
    if (!proprietaireIA(addr)) {
      if (path === '/studio/kling' && req.method === 'GET') return json(200, { ok: true, proprietaire: false });
      return json(403, { ok: false, raison: 'owner only (AI_OWNER on the server)' });
    }
    const journalKling = (o) => { try { require('fs').appendFileSync(KLING_JOURNAL, JSON.stringify(Object.assign({ t: Date.now() }, o)) + '\n'); } catch (e) { /* jamais bloquant */ } };
    if (path === '/studio/kling' && req.method === 'GET') {
      let essais = [];
      try { essais = require('fs').readFileSync(KLING_JOURNAL, 'utf8').trim().split('\n').filter(Boolean).slice(-20).map((l) => JSON.parse(l)).reverse(); } catch (e) { essais = []; }
      return json(200, { ok: true, proprietaire: true, actif: kling.actif(), modeles: require('./kling').MODELES, essais, programme: klingTg.etat(),
                         edition: klingEdition.vue(addr), wan: wan.vue(addr), entier: klingEntier.vue(addr), swoge: swogeElement.vue(),
                         apercu: { actif: klingApercu.actif(), modele: klingApercu.modele(), prixPireUsd: klingApercu.prixPireUsd(), parJour: require('./swap_apercu').PROPRIO_JOUR_MAX } });
    }
    /* L'element SWOGE (swoge_element.js, 15/10/2026), proprietaire seulement (verifie plus haut) :
       GET /studio/kling/swoge (l'etat ; avance le suivi d'un pas), POST …/prepare { vues: ['pied','profil'] }
       (Kling Image O1, 0,028 $ l'image, plafond du jour), POST …/vue { slot, image: data-URL JPEG/PNG },
       POST …/choisit { slot, id | 'site' | null }, POST …/element (creer ou recreer), POST …/supprime,
       GET …/image/<id> (une vue prete, avec la session). */
    /* La premiere image (premiere_image.js) : POST /studio/kling/premiere { video: data-URL MP4 | entier: <id>,
       cible } (extrait l'image 0, lance 2 candidats), GET …/<id> (l'etat ; avance le suivi),
       POST …/<id>/regenere, POST …/<id>/choisit { k | null }, GET …/<id>/image, GET …/<id>/candidat/<k>. */
    if (path === '/studio/kling/premiere' || path.startsWith('/studio/kling/premiere/')) {
      if (path === '/studio/kling/premiere') {
        if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
        let q;
        try { q = JSON.parse((await corps(req, klingEditionMod.CORPS_MAX)).toString('utf8') || '{}'); }
        catch (e) { return json(413, { ok: false, raison: 'unreadable or too large request (clip ' + (klingEditionMod.OCTETS_MAX / 1048576) + ' MB at most)' }); }
        if (!q || typeof q !== 'object') q = {};
        let r;
        try {
          if (q.entier) {
            const ch = klingEntier.cheminMorceau(String(q.entier), addr, 0);
            r = ch ? await premiereImage.prepare(addr, { chemin: ch, cible: q.cible, depuis: 'entier', entier: String(q.entier) })
                   : { ok: false, code: 404, raison: 'plan the whole video first (part 1 is not ready)' };
          } else {
            const d = /^data:[a-z0-9.+\/-]*;base64,/i.exec(String(q.video || ''));
            const octets = d ? Buffer.from(String(q.video).slice(d[0].length), 'base64') : Buffer.alloc(0);
            r = octets.length > klingEditionMod.OCTETS_MAX ? { ok: false, code: 413, raison: 'the clip is too large' } : await premiereImage.prepare(addr, { octets, cible: q.cible, depuis: 'clip' });
          }
        } catch (e) { console.error('[premiere] ' + (e && e.stack || e)); r = { ok: false, code: 500, raison: 'server error' }; }
        return json(r.ok ? 200 : (r.code || 500), r);
      }
      const pm = /^\/studio\/kling\/premiere\/([0-9a-f]{24})(?:\/(regenere|choisit|image|candidat)(?:\/(\d{1,2}))?)?$/.exec(path);
      if (!pm) return json(404, { ok: false, raison: 'unknown' });
      const [, pid, pgeste, pk] = pm;
      if (req.method === 'GET' && (pgeste === 'image' || pgeste === 'candidat')) {
        const f = premiereImage.fichier(pid, addr, pgeste === 'image' ? null : pk);
        if (!f) return json(404, { ok: false, raison: 'unknown picture' });
        res.writeHead(200, Object.assign({ 'content-type': f.type, 'content-length': f.octets.length, 'cache-control': 'no-store' }, cors));
        return res.end(f.octets);
      }
      if (!pgeste && req.method === 'GET') { await premiereImage.tour().catch(() => {}); const r = premiereImage.etat(pid, addr); return json(r.ok ? 200 : r.code, r); }
      if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
      let q = {};
      try { q = JSON.parse((await corps(req, 4096)).toString('utf8') || '{}'); } catch (e) { q = {}; }
      if (!q || typeof q !== 'object') q = {};
      let r;
      if (pgeste === 'regenere') r = await premiereImage.regenere(pid, addr);
      else if (pgeste === 'choisit') r = premiereImage.choisit(pid, addr, q.k === undefined ? null : q.k);
      else r = { ok: false, code: 404, raison: 'unknown' };
      return json(r.ok ? 200 : (r.code || 500), r);
    }
    if (path === '/studio/kling/swoge' || path.startsWith('/studio/kling/swoge/')) {
      const sim = /^\/studio\/kling\/swoge\/image\/([0-9a-f]{12})$/.exec(path);
      if (sim && req.method === 'GET') {
        const f = swogeElement.image(sim[1]);
        if (!f) return json(404, { ok: false, raison: 'unknown picture' });
        res.writeHead(200, Object.assign({ 'content-type': f.type, 'content-length': f.octets.length, 'cache-control': 'no-store' }, cors));
        return res.end(f.octets);
      }
      if (path === '/studio/kling/swoge' && req.method === 'GET') { await swogeElement.tour().catch(() => {}); return json(200, Object.assign({ ok: true }, swogeElement.vue())); }
      if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
      const geste = path.slice('/studio/kling/swoge/'.length);
      let q = {};
      try { q = JSON.parse((await corps(req, 15 * 1024 * 1024)).toString('utf8') || '{}'); }
      catch (e) { return json(413, { ok: false, raison: 'unreadable or too large request (10 MB picture at most)' }); }
      if (!q || typeof q !== 'object') q = {};
      let r;
      try {
        if (geste === 'prepare') r = await swogeElement.prepare({ vues: q.vues });
        else if (geste === 'vue') {
          const d = /^data:image\/(png|jpeg|jpg);base64,/i.exec(String(q.image || ''));
          r = d ? swogeElement.televerse(q.slot, Buffer.from(String(q.image).slice(d[0].length), 'base64')) : { ok: false, code: 400, raison: 'the picture must be a JPEG or PNG' };
        }
        else if (geste === 'choisit') r = swogeElement.choisit(q.slot, q.id === undefined ? null : q.id);
        else if (geste === 'element') r = await swogeElement.creeElement();
        else if (geste === 'supprime') r = await swogeElement.supprime();
        else r = { ok: false, code: 404, raison: 'unknown' };
      } catch (e) { console.error('[swoge-element] ' + (e && e.stack || e)); r = { ok: false, code: 500, raison: 'server error' }; }
      return json(r.ok ? 200 : (r.code || 500), Object.assign({}, r, { etat: swogeElement.vue() }));
    }
    /* Une video entiere (kling_entier.js). POST /studio/kling/entier : le corps
       BRUT (video/mp4, 100 Mo au plus), lu seulement ici, apres AI_OWNER ; la
       reponse vient tout de suite, le decoupage tourne en fond. Puis
       GET /studio/kling/entier/<id> (l'etat ; avance le suivi d'un pas),
       POST …/<id>/lance { images[], prompt, resolution, confirmeUsd },
       POST …/<id>/reessaie/<n>, POST …/<id>/recolle, POST …/<id>/abandonne,
       GET …/<id>/video (le resultat, avec la session). Tout n'agit que pour
       l'adresse de la session.
       « Animate my still » (15/10/2026, kling.js lanceAnime) : la meme route avec
       ?mode=anime (video entiere, morceaux enchaines) ou ?mode=anime-clip (un clip
       de 3 a 10 s, un morceau), puis …/<id>/lance { still: data-URL PNG/JPEG,
       note?, resolution, confirmeUsd } — toujours apres AI_OWNER (plus haut). */
    if (path === '/studio/kling/entier') {
      if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
      const mode = new URLSearchParams(req.url.split('?')[1] || '').get('mode');
      if (mode != null && mode !== 'anime' && mode !== 'anime-clip') { res.setHeader('connection', 'close'); return json(400, { ok: false, raison: 'unknown mode' }); }
      let r;
      try { r = await klingEntier.cree(addr, req, req.headers['content-length'], mode ? { anime: true, clip: mode === 'anime-clip' } : undefined); }
      catch (e) { console.error('[kling-entier] ' + (e && e.stack || e)); r = { ok: false, code: 500, raison: 'server error' }; }
      if (!r.ok) res.setHeader('connection', 'close');   /* le corps n'a peut-etre pas ete lu */
      return json(r.ok ? 200 : (r.code || 500), r);
    }
    const em = /^\/studio\/kling\/entier\/([0-9a-f]{24})(?:\/(lance|reessaie|recolle|abandonne|video|apercu)(?:\/(\d{1,3}))?)?$/.exec(path);
    if (em) {
      const [, eid, geste, num] = em;
      /* « Make the picture from the video » (kling_animer.html, 15/10/2026 soir) : swap_apercu.js sur le
         morceau 1 de CETTE passe prete, SWOGE a la place de la personne visee — toujours apres AI_OWNER
         (plus haut). POST …/apercu { cible, qui? }, GET …/apercu (l'etat), GET …/apercu/<k> (l'image). */
      if (geste === 'apercu') {
        const cleA = 'kling_' + eid;
        if (req.method === 'GET' && num != null) {
          const f = klingApercu.fichier(cleA, addr, num);
          if (!f) return json(404, { ok: false, raison: 'unknown picture' });
          res.writeHead(200, Object.assign({ 'content-type': f.type, 'content-length': f.octets.length, 'cache-control': 'no-store, private' }, cors));
          return res.end(f.octets);
        }
        if (req.method === 'GET') return json(200, klingApercu.etat(cleA, addr, false));
        if (req.method !== 'POST' || num != null) return json(405, { ok: false, raison: 'POST only' });
        let q = {};
        try { q = JSON.parse((await corps(req, 4096)).toString('utf8') || '{}'); } catch (e) { q = {}; }
        if (!q || typeof q !== 'object') q = {};
        klingApercu.menage();
        const src = klingEntier.sourceApercu(eid, addr);
        let r = src;
        if (src.ok) {
          try { r = await klingApercu.demande(addr, { cle: cleA, chemin: src.chemin, cotes: src.cotes, cible: q.cible, qui: q.qui, perso: { id: 'swoge' } }); }
          catch (e) { console.error('[kling-apercu] ' + (e && e.stack || e)); r = { ok: false, code: 500, raison: 'server error' }; }
        }
        return json(r.ok ? 200 : (r.code || 500), r);
      }
      if (!geste && req.method === 'GET') { klingEntier.tour().catch(() => {}); const r = klingEntier.etat(eid, addr); return json(r.ok ? 200 : r.code, r); }
      if (geste === 'video' && req.method === 'GET') {
        const f = klingEntier.resultat(eid, addr);
        if (!f) return json(404, { ok: false, raison: 'no result for this edit' });
        res.writeHead(200, Object.assign({ 'content-type': 'video/mp4', 'content-length': f.taille, 'cache-control': 'no-store',
          'content-disposition': 'inline; filename="' + f.nom + '"' }, cors));
        return require('fs').createReadStream(f.chemin).pipe(res);
      }
      if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
      let r;
      try {
        if (geste === 'lance') {
          let q;
          try { q = JSON.parse((await corps(req, klingEditionMod.CORPS_MAX)).toString('utf8') || '{}'); }
          catch (e) { return json(413, { ok: false, raison: 'unreadable or too large request (4 pictures of 6 MB at most)' }); }
          if (!q || typeof q !== 'object') q = {};
          /* la premiere image choisie, de CETTE video entiere seulement (premiere_image.js) */
          let premiere = null;
          if (q.premiere) {
            const c = premiereImage.choisie(String(q.premiere), addr);
            if (!c.ok) return json(c.code || 400, { ok: false, raison: c.raison });
            if (c.depuis !== 'entier' || c.entier !== eid) return json(400, { ok: false, raison: 'this first frame was made for another video — prepare it from this plan' });
            premiere = c;
          }
          r = await klingEntier.lance(eid, addr, { images: q.images, prompt: q.prompt, resolution: q.resolution, confirmeUsd: q.confirmeUsd, premiere, still: q.still, note: q.note });
        } else if (geste === 'reessaie' && num != null) r = await klingEntier.relance(eid, addr, num);
        else if (geste === 'recolle') r = await klingEntier.recolle(eid, addr);
        else if (geste === 'abandonne') r = klingEntier.abandonne(eid, addr);
        else r = { ok: false, code: 404, raison: 'unknown' };
      } catch (e) { console.error('[kling-entier] ' + (e && e.stack || e)); r = { ok: false, code: 500, raison: 'server error' }; }
      return json(r.ok ? 200 : (r.code || 500), r);
    }
    /* Wan 2.2 Animate Replace (fal) : { video, image?, resolution, audio }. Le
       resultat final (son remis) ne sort que pour l'adresse qui l'a lance. */
    if (path === '/studio/kling/wan') {
      if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
      let q;
      try { q = JSON.parse((await corps(req, klingEditionMod.CORPS_MAX)).toString('utf8') || '{}'); }
      catch (e) { return json(413, { ok: false, raison: 'unreadable or too large request (clip ' + (wanMod.OCTETS_MAX / 1048576) + ' MB, picture 6 MB at most)' }); }
      if (!q || typeof q !== 'object') q = {};
      const d = /^data:[a-z0-9.+\/-]*;base64,/i.exec(String(q.video || ''));
      const octets = d ? Buffer.from(String(q.video).slice(d[0].length), 'base64') : Buffer.alloc(0);
      let r;
      try { r = await wan.lance({ addr, octets, image: q.image, resolution: q.resolution, garderSon: q.audio !== 'off' }); }
      catch (e) { console.error('[wan] ' + (e && e.stack || e)); r = { ok: false, code: 500, raison: 'server error' }; }
      return json(r.ok ? 200 : (r.code || 500), r);
    }
    const wm = /^\/studio\/kling\/wan\/([0-9a-f]{24})(\/video)?$/.exec(path);
    if (wm && req.method === 'GET') {
      if (!wm[2]) { const r = await wan.rafraichit(wm[1], addr); return json(r.ok ? 200 : r.code, r); }
      const f = wan.resultat(wm[1], addr);
      if (!f) return json(404, { ok: false, raison: 'no result for this edit' });
      res.writeHead(200, Object.assign({ 'content-type': f.type, 'content-length': f.octets.length, 'cache-control': 'no-store',
        'content-disposition': 'inline; filename="wan_' + wm[1] + '.mp4"' }, cors));
      return res.end(f.octets);
    }
    /* L'edition d'un clip (Kling O1) : { video: data-URL MP4, image?: data-URL
       PNG/JPEG (absente : SWOGE), prompt, resolution, audio }. Le corps n'est lu
       qu'apres AI_OWNER ; l'en-tete MP4 est relu ici, le type annonce ne prouve rien. */
    if (path === '/studio/kling/edition') {
      if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
      let q;
      try { q = JSON.parse((await corps(req, klingEditionMod.CORPS_MAX)).toString('utf8') || '{}'); }
      catch (e) { return json(413, { ok: false, raison: 'unreadable or too large request (clip ' + (klingEditionMod.OCTETS_MAX / 1048576) + ' MB, picture ' + (klingEditionMod.IMAGE_OCTETS_MAX / 1048576) + ' MB at most)' }); }
      if (!q || typeof q !== 'object') q = {};
      const d = /^data:[a-z0-9.+\/-]*;base64,/i.exec(String(q.video || ''));
      const octets = d ? Buffer.from(String(q.video).slice(d[0].length), 'base64') : Buffer.alloc(0);
      let premiere = null;
      if (q.premiere) {
        const c = premiereImage.choisie(String(q.premiere), addr);
        if (!c.ok) return json(c.code || 400, { ok: false, raison: c.raison });
        if (c.depuis !== 'clip') return json(400, { ok: false, raison: 'this first frame was made for a whole video, not for this clip' });
        premiere = c;
      }
      let r;
      try { r = await klingEdition.lance({ addr, octets, image: q.image, prompt: q.prompt, resolution: q.resolution, audio: q.audio, premiere }); }
      catch (e) { console.error('[kling-edition] ' + (e && e.stack || e)); r = { ok: false, code: 500, raison: 'server error' }; }
      return json(r.ok ? 200 : (r.code || 500), r);
    }
    const m = /^\/studio\/kling\/([0-9A-Za-z_-]{1,64})$/.exec(path);
    if (m && req.method === 'GET') {
      const r = await kling.etat(m[1]);
      /* une edition : sa fin efface le clip et s'ecrit une fois (kling_edition.js) */
      const edition = klingEdition.connue(m[1]);
      if (r.ok && (r.statut === 'succeeded' || r.statut === 'failed')) {
        if (edition) klingEdition.conclut(m[1], r);
        else journalKling({ id: r.id, statut: r.statut, duree: r.duree, message: r.message });
      }
      return json(r.ok ? 200 : r.code, Object.assign(r, edition ? { edition: true } : {}));
    }
    if (path !== '/studio/kling' || req.method !== 'POST') return json(404, { ok: false, raison: 'unknown' });
    let q;
    try { q = JSON.parse((await corps(req, 14 * 1024 * 1024)).toString('utf8') || '{}'); }
    catch (e) { return json(400, { ok: false, raison: 'unreadable request (the picture must stay under 10 MB)' }); }
    const r = await kling.lance({ prompt: q && q.prompt, image: q && q.image, modele: q && q.modele, duree: q && q.duree, resolution: q && q.resolution, audio: q && q.audio });
    if (r.ok) journalKling({ id: r.id, modele: r.modele, duree: r.duree, resolution: r.resolution, audio: r.audio, image: r.image, estimationUsd: r.estimationUsd });
    return json(r.ok ? 200 : (r.code || 500), r);
  }
  /* ---- LES PLANCHES DE SPRITES ISO (planches.js) — proprietaire seulement ----
   * AI_OWNER revérifié a CHAQUE requete, avant toute lecture du corps ; le lot
   * part pour l'adresse de la session (jamais une adresse du corps) ; aucun
   * debit de $SWOGE (c'est le compte xAI du proprietaire qui paie) ; les clips,
   * planches et fiches ne sortent que pour le proprietaire qui a lance le lot. */
  if (path === '/studio/planches' || path.startsWith('/studio/planches/')) {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS',
                   'access-control-allow-headers': 'content-type, authorization' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    const jeton = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const addr = jeton ? sessionJoueur.lire(game.sessionSecret, jeton) : null;
    if (!addr) return json(401, { ok: false, raison: 'sign in with your wallet first' });
    if (!proprietaireIA(addr)) {
      if (path === '/studio/planches' && req.method === 'GET') return json(200, { ok: true, proprietaire: false });
      return json(403, { ok: false, raison: 'owner only (AI_OWNER on the server)' });
    }
    if (path === '/studio/planches' && req.method === 'GET') {
      return json(200, Object.assign({ ok: true, proprietaire: true, actif: studioXai.actif() }, await planches.vue(addr)));
    }
    const fm = /^\/studio\/planches\/fichier\/([0-9a-f]{24})\/((?:[a-z_0-9]{1,32}\/)?[a-z_0-9]{1,48}\.(?:webp|png|json|mp4))$/.exec(path);
    if (fm && req.method === 'GET') {
      const x = planches.fichier(fm[1], fm[2], addr);
      if (!x) return json(404, { ok: false, raison: 'unknown file' });
      res.writeHead(200, Object.assign({ 'content-type': x.type, 'content-length': x.octets.length, 'cache-control': 'no-store' }, cors));
      return res.end(x.octets);
    }
    const lm = /^\/studio\/planches\/lot\/([0-9a-f]{24})$/.exec(path);
    if (lm && req.method === 'GET') { const r = planches.etat(lm[1], addr); return json(r.ok ? 200 : r.code, r); }
    /* refaire la finition sur les clips deja payes : aucun appel xAI (planches.refais) */
    const rm = /^\/studio\/planches\/refinition\/([0-9a-f]{24})$/.exec(path);
    if (rm && req.method === 'POST') { const r = planches.refais(rm[1], addr); return json(r.ok ? 200 : r.code, r); }
    if (path !== '/studio/planches' || req.method !== 'POST') return json(404, { ok: false, raison: 'unknown' });
    let q;
    try { q = JSON.parse((await corps(req, 4 * 1024)).toString('utf8') || '{}'); }
    catch (e) { return json(400, { ok: false, raison: 'unreadable request' }); }
    let r;
    try { r = await planches.lance({ addr, lot: q && q.lot }); }    /* addr = la SESSION, jamais une adresse lue dans le corps */
    catch (e) { console.error('[planches] ' + (e && e.stack || e)); r = { ok: false, code: 500, raison: 'server error' }; }
    return json(r.ok ? 200 : (r.code || 500), r);
  }
  /* ---- LES VIGNETTES ANIMEES DU STUDIO (vignettes.js) — proprietaire seulement ----
   * Memes gardes que les planches : AI_OWNER revérifié avant toute lecture du corps,
   * le lot part pour l'adresse de la SESSION, les clips ne sortent que pour le
   * proprietaire qui a lance le lot ; aucun debit de $SWOGE. */
  if (path === '/studio/vignettes' || path.startsWith('/studio/vignettes/')) {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS',
                   'access-control-allow-headers': 'content-type, authorization' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    const jeton = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const addr = jeton ? sessionJoueur.lire(game.sessionSecret, jeton) : null;
    if (!addr) return json(401, { ok: false, raison: 'sign in with your wallet first' });
    if (!proprietaireIA(addr)) {
      if (path === '/studio/vignettes' && req.method === 'GET') return json(200, { ok: true, proprietaire: false });
      return json(403, { ok: false, raison: 'owner only (AI_OWNER on the server)' });
    }
    if (path === '/studio/vignettes' && req.method === 'GET') {
      return json(200, Object.assign({ ok: true, proprietaire: true, actif: studioXai.actif() }, await vignettes.vue(addr)));
    }
    const fm = /^\/studio\/vignettes\/fichier\/([0-9a-f]{24})\/([a-z0-9-]{1,48}\.(?:mp4|webm))$/.exec(path);
    if (fm && req.method === 'GET') {
      const x = vignettes.fichier(fm[1], fm[2], addr);
      if (!x) return json(404, { ok: false, raison: 'unknown file' });
      res.writeHead(200, Object.assign({ 'content-type': x.type, 'content-length': x.octets.length, 'cache-control': 'no-store' }, cors));
      return res.end(x.octets);
    }
    const lm = /^\/studio\/vignettes\/lot\/([0-9a-f]{24})$/.exec(path);
    if (lm && req.method === 'GET') { const r = vignettes.etat(lm[1], addr); return json(r.ok ? 200 : r.code, r); }
    if (path !== '/studio/vignettes' || req.method !== 'POST') return json(404, { ok: false, raison: 'unknown' });
    let q;
    try { q = JSON.parse((await corps(req, 4 * 1024)).toString('utf8') || '{}'); }
    catch (e) { return json(400, { ok: false, raison: 'unreadable request' }); }
    let r;
    try { r = await vignettes.lance({ addr, lot: q && q.lot }); }    /* addr = la SESSION, jamais une adresse lue dans le corps */
    catch (e) { console.error('[vignettes] ' + (e && e.stack || e)); r = { ok: false, code: 500, raison: 'server error' }; }
    return json(r.ok ? 200 : (r.code || 500), r);
  }
  if (path === '/studio/essai-montage' || path.startsWith('/studio/essai-montage/')) {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS',
                   'access-control-allow-headers': 'content-type, authorization' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    const jeton = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const addr = jeton ? sessionJoueur.lire(game.sessionSecret, jeton) : null;
    if (!addr) return json(401, { ok: false, raison: 'sign in with your wallet first' });
    /* Un autre portefeuille apprend qu'il n'est pas proprietaire, rien d'autre ;
       tout autre geste est refuse AVANT de lire le corps (un clip de 36 Mo). */
    if (!proprietaireIA(addr)) {
      if (path === '/studio/essai-montage' && req.method === 'GET') return json(200, { ok: true, proprietaire: false });
      return json(403, { ok: false, raison: 'owner only (AI_OWNER on the server)' });
    }
    if (path === '/studio/essai-montage' && req.method === 'GET') {
      return json(200, Object.assign({ ok: true, proprietaire: true }, essaiMontage.vue(addr), { actif: studioXai.actif() }));
    }
    const m = /^\/studio\/essai-montage\/([0-9a-f]{24})$/.exec(path);
    if (m && req.method === 'GET') { const r = essaiMontage.etat(m[1], addr); return json(r.ok ? 200 : r.code, r); }
    if (path !== '/studio/essai-montage') return json(404, { ok: false, raison: 'unknown test' });
    if (req.method !== 'POST') return json(405, { ok: false, raison: 'GET or POST' });
    let q;
    try { q = JSON.parse((await corps(req, 36 * 1024 * 1024)).toString('utf8') || '{}'); }
    catch (e) { return json(400, { ok: false, raison: 'unreadable request (the clip must stay under 25 MB)' }); }
    if (!q || typeof q !== 'object') q = {};
    /* data-URL base64 : le type annonce ne prouve rien, l'en-tete MP4 est relu par le module */
    const d = /^data:[a-z0-9.+\/-]*;base64,/i.exec(String(q && q.video || ''));
    const octets = d ? Buffer.from(String(q.video).slice(d[0].length), 'base64') : Buffer.alloc(0);
    let r;
    try { r = await essaiMontage.lance({ addr, octets, sens: q.sens, prompt: q.prompt }); }
    catch (e) {
      console.error('[essai-montage] ' + (e && e.stack || e));
      r = { ok: false, code: 500, raison: 'server error' };
    }
    return json(r.ok ? 200 : (r.code || 500), r);
  }
  /* ---- L'ONGLET VOICE (studio_son.js, 16/10/2026) ----
   * GET /studio/son/catalogue : public (prix, bornes, voix de la bibliotheque ElevenLabs) ;
   * GET /studio/son/mes : les resultats encore gardes de la SESSION ;
   * POST /studio/son/voix { texte, voix, modele, langue, confirmeUsd } et
   * POST /studio/son/musique { prompt, secondes, instrumental, confirmeUsd } : payes au credit en
   * dollars de la session, le prix montre recompare ici ; GET /studio/son/fichier/<id> : le MP3,
   * avec la session qui l'a paye seulement. Aucune adresse n'est lue dans le corps. */
  if (path === '/studio/son/catalogue' || path === '/studio/son/mes' || path === '/studio/son/voix' || path === '/studio/son/musique'
      || path.startsWith('/studio/son/fichier/')) {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS',
                   'access-control-allow-headers': 'content-type, authorization' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (path === '/studio/son/catalogue') {
      let c;
      try { c = await studioSon.catalogue(); } catch (e) { console.error('[studio son] ' + (e && e.stack || e)); c = { ok: false, actif: false, note: 'Voice and music are unavailable right now.' }; }
      return json(200, c);
    }
    const jeton = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const addr = jeton ? sessionJoueur.lire(game.sessionSecret, jeton) : null;
    if (!addr) return json(401, { ok: false, raison: 'sign in with your wallet first' });
    if (path === '/studio/son/mes') return json(200, { ok: true, fichiers: studioSon.mes(addr) });
    if (path.startsWith('/studio/son/fichier/')) {
      if (req.method !== 'GET') return json(405, { ok: false, raison: 'GET only' });
      const f = studioSon.fichier(path.slice('/studio/son/fichier/'.length), addr);
      if (!f) return json(404, { ok: false, raison: 'this file is not here (files are kept 48 h, for the wallet that paid)' });
      res.writeHead(200, Object.assign({ 'content-type': 'audio/mpeg', 'content-length': f.taille, 'cache-control': 'no-store, private',
        'content-disposition': 'inline; filename="' + f.nom + '"' }, cors));
      return require('fs').createReadStream(f.chemin).pipe(res);
    }
    if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
    let q;
    try { q = JSON.parse((await corps(req, 64 * 1024)).toString('utf8') || '{}'); }
    catch (e) { return json(413, { ok: false, raison: 'unreadable or too large request' }); }
    if (!q || typeof q !== 'object') q = {};
    let r;
    try {
      r = path === '/studio/son/voix'
        ? await studioSon.voixOff({ addr, texte: q.texte, voix: q.voix, modele: q.modele, langue: q.langue, confirmeUsd: q.confirmeUsd })
        : await studioSon.musique({ addr, prompt: q.prompt, secondes: q.secondes, instrumental: q.instrumental, confirmeUsd: q.confirmeUsd });
    } catch (e) {
      console.error('[studio son] ' + (e && e.stack || e));
      r = { ok: false, code: 500, raison: 'server error — you were not charged' };
    }
    return json(r.ok ? 200 : (r.code || 500), r);
  }
  if (path === '/studio/media/catalogue' || path === '/studio/media/image' || path === '/studio/media/video'
      || path.startsWith('/studio/media/video/')) {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS',
                   'access-control-allow-headers': 'content-type, authorization' };
    const json = (code, o) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); return res.end(JSON.stringify(o)); };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (path === '/studio/media/catalogue') {
      const M = studioMedia.MESURE;
      return json(200, Object.assign(studioMedia.catalogue(await studioChat.coursSwoge(), { grok: studioXai.actif(), openai: studioOpenai.actif(), gratuit: studioGratuit.actif() }), {
        mesure: { images: M.images, videos: M.videos, echecs: M.echecs, depassements: M.depassements, sansUsage: M.sansUsage, reprises: M.reprises, reprisesRendues: M.reprisesRendues,
                  gratuites: M.gratuites,
                  coutUsd: Number(M.coutUsd.toFixed(4)), factureUsd: Number(M.factureUsd.toFixed(4)) } }));
    }
    const jeton = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const addr = jeton ? sessionJoueur.lire(game.sessionSecret, jeton) : null;
    if (!addr) return json(401, { ok: false, raison: 'sign in with your wallet first' });
    if (path.startsWith('/studio/media/video/')) {
      const r = studioMedia.etatVideo(decodeURIComponent(path.slice('/studio/media/video/'.length)), addr);
      return json(r.ok ? 200 : r.code, r);
    }
    if (req.method !== 'POST') return json(405, { ok: false, raison: 'POST only' });
    if (!studioXai.actif() && !studioOpenai.actif() && !studioGratuit.actif()) return json(503, { ok: false, raison: 'Image and video generation is not switched on yet.' });
    let q;
    try { q = JSON.parse((await corps(req, 9 * 1024 * 1024)).toString('utf8') || '{}'); }
    catch (e) { return json(400, { ok: false, raison: 'unreadable request (an attached image must stay under 6 MB)' }); }
    /* Voir depsMedia : la demande comprise avec son fil (Claude Haiku 4.5) et
       l'image officielle de SWOGE, lue sur le site — studio_comprend.js. */
    /* Une image OU une video se paie au credit en dollars. La video au credit prend une reserve
       DURABLE (credits.soldeDurable, 14/10) : gardee a un redemarrage avec l'identifiant xAI, reglee
       une fois par le suivi repris (studio_media.reprendVideos, au demarrage) — et non rendue au
       demarrage pendant qu'xAI facture. Le $SWOGE ne change pas. */
    const enVideo = path === '/studio/media/video';
    const pay = payeurDe(addr, q.payeur, enVideo ? 'video' : 'image');
    const deps = pay.credit ? Object.assign(depsMedia(), { cours: pay.cours, solde: enVideo ? credits().soldeDurable('video') : pay.solde }) : depsMedia();
    const base = { addr, modele: q.modele, prompt: q.prompt, format: q.format, image: q.image, contexte: q.contexte };
    const rid = reprises.ridOk(q.rid) ? q.rid : null;
    if (rid) reprises.note(addr, rid, { genre: path === '/studio/media/image' ? 'image' : 'video', status: 'pending' });
    let r;
    try {
      r = path === '/studio/media/image'
        ? await studioMedia.images(Object.assign(base, { n: q.n, fournisseur: q.fournisseur }), deps)
        : await studioMedia.lanceVideo(Object.assign(base, { duree: q.duree, resolution: q.resolution }), deps);
    } catch (e) {
      console.error('[studio] ' + (e && e.stack || e));
      r = { ok: false, code: 500, raison: 'server error — you were not charged' };
    }
    if (pay.credit) r = enCredit(r, addr);
    if (rid) reprises.note(addr, rid, Object.assign({}, r, { status: r.ok ? (r.genre === 'video' ? 'started' : 'done') : 'failed' }));
    return json(r.ok ? 200 : (r.code || 500), r);
  }

  /* L'economie $SWOGE lue sur la chaine (offre, brule, coffre) : la carte de
     l'accueil et le whitepaper ne recopient plus de chiffres. Voir economie.js. */
  if (path === '/economie.json') {
    const e = await economie.etat();
    res.writeHead(e.ok ? 200 : 503, { 'content-type': 'application/json; charset=utf-8',
                         'access-control-allow-origin': '*',
                         'cache-control': 'public, max-age=60' });
    return res.end(JSON.stringify(e));
  }

  if (path === '/vitrine.json') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8',
                         'access-control-allow-origin': '*',
                         'cache-control': 'public, max-age=60' });
    return res.end(JSON.stringify(game.vitrineChiffres()));
  }

  if (path === '/paris/calendrier') {
    const t = Date.now();
    const l = paris.ouverts(t).map((m) => paris.vue(m, t));
    /* ---- LE DIRECT, ET LA DATE DE RETOUR ----
     * Deux choses que la page ne peut pas deviner, et qui viennent de la meme
     * source gratuite. On les POSE sur la reponse plutot que d'ouvrir une
     * seconde route : la page fait deja cet appel, et un aller-retour de plus
     * pour deux champs serait une latence de plus a chaque ouverture.
     * Rien ici n'attend le reseau — voir `directFrais`. */
    avecDirect(l, t);
    /* ---- ET LES SPORTS, AVEC LEURS NOMS ----
     * Une rencontre porte la CLE de son sport — « foot » — parce que c'est
     * elle qui sert a tout le reste du serveur. Le nom lisible vit dans le
     * catalogue, et sans lui la page affichait « FOOT · TEST LEAGUE » sur son
     * affiche. Le recopier dans la page ferait un second endroit ou nommer
     * les sports, et le jour ou l'un s'ajoute il n'y serait pas. */
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8',
                         'access-control-allow-origin': '*',
                         'cache-control': 'public, max-age=60' });
    return res.end(JSON.stringify({ t, sports: paris.catalogue().sports, matchs: l,
                                    directs: enDirect(t),
                                    reprises: directCache.reprises }));
  }

  /* L'etat de l'alimentation, et de quoi la relancer a la main.
     « Pourquoi n'y a-t-il pas plus de matchs ? » avait trois reponses
     possibles — pas de cle, cle invalide, ligues hors saison — qui ne se
     distinguaient qu'en lisant les journaux de l'hebergeur. Elle se lit
     maintenant dans le panneau. La cle n'est JAMAIS rendue, seulement le
     fait qu'elle soit posee. */
  if (path === '/paris/import') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    const q = await donPost(req);
    if (String(q.go) === '1') {
      /* L'import ne deplace pas d'argent — pas de motif exige — mais il change
         ce sur quoi les gens parient. Il reste donc un POST journalise. */
      const nonV = gardeEcriture(req, session, 'parisImport', 'x');
      if (nonV) return refusEcriture(res, nonV);
      try {
        /* Les rencontres ne coutent AUCUN credit : ce bouton est gratuit,
           on peut le presser sans compter. */
        const combien = await parisImport.importeMatchs();
        adminlog.ajoute({ acteur, action: 'parisImport', cible: null,
                          apres: `${combien} rencontre(s)`, ip: qui(req) });
        paris.charge();                       // sinon le serveur sert l'ancien
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ lance: true, rencontres: combien,
                                        etat: etatImportEtEnJeu() }));
      } catch (e) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ lance: true, error: e.message,
                                        etat: etatImportEtEnJeu() }));
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(etatImportEtEnJeu()));
  }

  /* ---- LE JOURNAL DU DIRECT EN JEU, UN JOUR BRUT (lot 7, 11/10/2026) ----
   * `GET /paris/en-jeu/journal?jour=AAAA-MM-JJ` : le fichier .jsonl d'un jour,
   * tel quel, pour `outils/releve_en_jeu.js` (le bilan rejoue hors serveur, 0
   * credit) ; sans `jour`, la liste des jours et leur taille. Lecture seule,
   * aucun geste ; le journal ne porte ni cle ni URL d'appel. Protegee comme
   * /paris/import. Le jour est valide AVANT tout acces au disque (400), un
   * jour absent rend 404. */
  if (path === '/paris/en-jeu/journal') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    const r = parisEnJeu.reponseJournal(new URLSearchParams(req.url.split('?')[1] || '').get('jour'));
    res.writeHead(r.code, { 'content-type': r.type, 'cache-control': 'no-store' });
    return res.end(r.corps);
  }

  /* ---- LE JOURNAL DES RELEVES DE PRIX, UN JOUR BRUT (lot 1, 10/10/2026) ----
   * `GET /paris/journal-prix?jour=AAAA-MM-JJ` : le fichier .jsonl d'un jour,
   * tel quel, pour `outils/age_prix.js --telecharge`, qui le fige hors du
   * volume avant la purge. Lecture seule, aucun geste, aucun credit ; le
   * journal ne porte ni cle ni URL d'appel. Protegee comme /paris/import : il
   * dit ce qu'on vend et a quel prix. Le jour est valide par
   * `prixJournal.reponseJour` AVANT tout acces au disque (400), un jour
   * absent rend 404. La liste des jours est dans /paris/import
   * (`journalPrix.jours`). */
  if (path === '/paris/journal-prix') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    const r = prixJournal.reponseJour(new URLSearchParams(req.url.split('?')[1] || '').get('jour'));
    res.writeHead(r.code, { 'content-type': r.type, 'cache-control': 'no-store' });
    return res.end(r.corps);
  }

  /* ---- LES TRENTE DERNIERS ENVOIS VERS TELEGRAM ----
   *
   * A brancher des qu'une annonce manque. Elle repond a la seule question qui
   * compte et que le code ne peut pas trancher : est-ce que l'appel est PARTI,
   * et qu'est-ce que Telegram a REPONDU ?
   *
   *   actif:false          → TG_BOT_TOKEN ou TG_CHAT_ID n'est pas pose ici
   *   code:400 desc:"...wrong file identifier/HTTP URL specified"
   *                        → l'image est injoignable ou dans un format refuse
   *   code:403             → le robot n'est pas dans le canal, ou en a ete sorti
   *   code:429             → cadence depassee, les envois s'empilent
   *   code:'reseau'        → l'appel n'est jamais arrive jusqu'a Telegram
   *   aucune ligne du tout → l'annonce n'a pas ete declenchee cote jeu
   *
   * Protegee : le carnet porte des noms de joueurs et des montants. */
  if (path === '/tg/journal') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(tg.journal(), null, 2));
  }

  /* Ce que les joueurs touchent vraiment. Sert a reordonner le menu sur des
     chiffres plutot qu'au jugement. Protegee non parce que c'est sensible —
     il n'y a aucune adresse la-dedans — mais parce que c'est un outil
     d'exploitation, et qu'une page publique de plus est une surface de plus. */
  /* ---- LIRE LE JOURNAL ADMIN ----
   *
   * « Un journal qu'on ne lit pas ne sert qu'apres coup. » Il a donc une route
   * et un onglet. Cherchable sur la cible, le motif, le geste et l'acteur :
   * les quatre questions qu'on se pose devant un chiffre faux. */
  /* ---- LES REGLAGES A CHAUD ----
   *
   * Lire est libre ; ecrire est un POST journalise avec l'avant et l'apres.
   * C'est la ligne de journal qui rend ce pouvoir tenable : un reglage qui
   * change sans laisser de trace est un chiffre qu'on ne saura jamais
   * expliquer trois semaines plus tard. */
  if (path === '/reglages') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    if (req.method !== 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ reglages: reglages.etat(), fichier: reglages.FICHIER }, null, 2));
    }
    const d = await donPost(req);
    const nonV = gardeEcriture(req, session, 'reglage', d.motif);
    if (nonV) return refusEcriture(res, nonV);
    const r = reglages.pose(d.cle, d.valeur === undefined ? null : d.valeur);
    if (!r.ok) return refusEcriture(res, r.error);
    adminlog.ajoute({ acteur, action: 'reglage', cible: String(d.cle),
                      avant: String(r.avant), apres: String(r.apres),
                      motif: d.motif || (r.remis ? 'remise a la valeur d origine' : ''),
                      ip: qui(req) });
    console.log(`[reglages] ${d.cle} : ${r.avant} -> ${r.apres}${r.remis ? ' (remis)' : ''}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, ...r, reglages: reglages.etat() }));
  }
  if (path === '/adminlog') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    const q = new URLSearchParams(req.url.split('?')[1] || '');
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(adminlog.lit({
      q: q.get('q'), action: q.get('action'),
      limite: q.get('limite'), debut: q.get('debut'),
    }), null, 2));
  }
  /* ---- LA FICHE D'UN JOUEUR ----
   *
   * Le panneau n'avait qu'une ligne depliable. « Je n'ai pas recu mon gain »
   * n'avait donc pas de reponse en moins de dix minutes — c'est le message le
   * plus frequent qu'un exploitant recoit, et celui que le panneau soutenait
   * le moins. Tout ce qu'il faut pour repondre tient ici, y compris le journal
   * du joueur, qui existait deja dans journal.js et que rien n'affichait. */
  if (path === '/player') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    const q = new URLSearchParams(req.url.split('?')[1] || '');
    const a = String(q.get('addr') || '').toLowerCase();
    const cible = /^0x[0-9a-f]{40}$/.test(a) ? a : game.trouveJoueur(q.get('addr'));
    if (!cible) {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'unknown player' }));
    }
    let histo = { evenements: [] };
    try { histo = journal.lit(cible, { limite: 120 }); }
    catch (e) { histo = { evenements: [], erreur: e.message }; }
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ...game.ficheAdmin(cible), journal: histo }, null, 2));
  }
  if (path === '/taps') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(game.tapsAdmin(), null, 2));
  }

  /* L'etat de la boutique : ce qui reste, et qui detient quoi. */
  if (path === '/boutique/etat') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(game.boutiqueAdmin()));
  }
  if (path === '/paris/aregler') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    /* Seules les rencontres qui font attendre un joueur sont listees ; celles
       sans pari sont comptees, pour que l'ecran dise qu'elles existent et
       qu'elles ne demandent rien. */
    const tous = game.parisAregler(Date.now(), { tous: true });
    const matchs = tous.filter((x) => x.paris > 0);
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ matchs, sansPari: tous.length - matchs.length }));
  }

  if (path === '/paris/liste') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    const q = new URLSearchParams(req.url.split('?')[1] || '');
    const r = game.tousParis({
      q: q.get('q'), etat: q.get('etat') || 'tous',
      debut: Number(q.get('debut')) || 0,
      limite: Math.min(200, Number(q.get('limite')) || 50),
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(r));
  }

  /* ---- LA VALEUR DE CLOTURE PAR PARIEUR (lot 2, 10/10/2026) ----
   * `GET /paris/clv[?addr=0x…]` : la collecte decrite (clv.bilan) — ce que
   * chaque adresse a pris avant que le marche ne bouge, sous ses portes
   * (aucun chiffre sous 40 rencontres, aucun verdict avant la porte 1). Elle
   * nomme des joueurs et ce qu'ils misent : derriere la garde admin, comme
   * /paris/liste. Lecture seule, aucun geste (pas de gardeEcriture), aucun
   * credit : rien n'agit sur une adresse. `addr` ne fait que filtrer le
   * detail. */
  if (path === '/paris/clv') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    const q = new URLSearchParams(req.url.split('?')[1] || '');
    const a = String(q.get('addr') || '').trim().toLowerCase().slice(0, 100);
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(game.clvParAdresse({ now: Date.now(), addr: a || null })));
  }

  /* ---- LA MISE PAR SPORT (lot 3, 10/10/2026) ----
   * `GET /paris/mises[?jours=N]` : game.misesParSport sur N jours (30 par
   * defaut, borne de 1 a 90), par jeton puis par sport. Lu chaque jour pendant
   * l'observation des sports a deux issues : il dit quel sport porte l'argent
   * (l'ordre de bascule) et si quelqu'un exploite l'Elo. Il compte les
   * adresses et ce qu'elles misent : derriere la garde admin, comme
   * /paris/liste. Lecture seule, aucun geste, aucun credit. */
  if (path === '/paris/mises') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    const q = new URLSearchParams(req.url.split('?')[1] || '');
    const j = Math.min(90, Math.max(1, Math.floor(Number(q.get('jours')) || 30)));
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify(game.misesParSport(j * 86400000, Date.now())));
  }

  if (path === '/paris/regle' || path === '/paris/rembourse') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    const q = await donPost(req);
    const geste = path === '/paris/regle' ? 'pariRegle' : 'pariRembourse';
    const nonV = gardeEcriture(req, session, geste, q.motif);
    if (nonV) return refusEcriture(res, nonV);
    try {
      /* ---- LE SCORE D'ABORD, LA LETTRE ENSUITE ----
       * Un seul argument descend dans `regleMatch` : deux champs pour dire la
       * meme chose finiraient par se contredire, et rien ne dirait lequel
       * croire pendant que l'un des deux paie les mauvaises personnes.
       * `resultat=` reste accepte — les sports sans score comptable en ont
       * besoin, et les habitudes de la ligne de commande aussi. */
      const r = path === '/paris/regle'
        ? game.regleMatch(q.match, q.score || q.resultat)
        : game.rembourseMatch(q.match);
      persist();
      if (path === '/paris/regle') notifyBetsSettled(r);
      /* L'heure du reglement A LA MAIN, pour mesurer aussi ce delai-la (lot
         4). Dans son propre try : le paiement est fait, une note ratee ne doit
         pas rendre une erreur au proprietaire. */
      if (path === '/paris/regle') {
        try {
          const mr = paris.match(q.match);
          reglementJournal.noteRegle(q.match, Date.now(), q.score || q.resultat, 'main',
            { source: 'main', ligue: mr && mr.source ? mr.source.ligue : null });
        }
        catch (e) { console.log('[reglement] journal : reglement non note —', e.message); }
      }
      /* `avant` porte le RESULTAT CHOISI, pas un solde : c'est la seule chose
         qui puisse etre fausse dans ce geste, et la seule qu'on voudra relire
         quand un joueur contestera. */
      adminlog.ajoute({ acteur, action: geste, cible: String(q.match || ''),
                        avant: geste === 'pariRegle'
                          ? String(q.score || q.resultat) : null,
                        /* `r.payes` et `r.total` n existaient pas : le journal disait
                           « 0 paye(s), 0 $SWOGE » a chaque reglement. Les vrais champs,
                           et la monnaie du ticket. */
                        apres: geste === 'pariRegle'
                          ? `${r.gagnants || 0} paid, ${r.perdus || 0} lost, ${payeParMonnaie(r)} out`
                          : `${r.paris || 0} bet(s) refunded, ${renduParMonnaie(r)}`,
                        motif: q.motif, ip: qui(req) });
      console.log('[paris]', JSON.stringify(r));
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(r));
    } catch (e) {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: e.message }));
    }
  }
    if (path === '/stats') {
    if (!authed) return refuse(req, res, false);
    rate(req, true);
    const qs2 = new URLSearchParams(req.url.split('?')[1] || '');
    const bd = game.owedBreakdown();
    const owed = bd.balances.add(bd.staked).add(bd.pending).add(bd.jackpot);
    const pot = await chain.vaultPot();
    const fmt = (w) => (w ? ethers.utils.formatUnits(w, cfg.DECIMALS) : null);
    const surplus = pot && pot.gt(owed) ? pot.sub(owed) : ethers.BigNumber.from(0);
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({
      vaultPot: fmt(pot),                    // $SWOGE currently in the contract
      owedToPlayers: fmt(owed),              // total owed (the 4 lines below)
      owedBalances: fmt(bd.balances),        //   player balances
      owedStaked: fmt(bd.staked),            //   staked
      owedPending: fmt(bd.pending),          //   pending stake yield
      owedJackpot: fmt(bd.jackpot),          //   les deux cagnottes progressives
      owedJackpotPusher: fmt(bd.jackpotPusher),
      owedJackpotBoulier: fmt(bd.jackpotBoulier),
      ownerSurplus: fmt(pot ? surplus : null), // <-- safe amount you can withdraw
      jackpot: game.jackpotStr(), cagnotteBoulier: game.boulierPotStr(),
      totalStaked: fmt(game.totalStaked()),
      /* Combien de temps le coffre tient au rythme actuel. L'alarme de
         solvabilite ne sonne qu'une fois passe dessous ; ceci previent. */
      autonomie: game.autonomie(pot),
      capaciteStaking: game.capaciteStaking(),
      /* Preleve sur les retraits depuis toujours. Cette somme est DEJA dans le
         coffre et compte deja dans le surplus : ce n'est pas un montant a
         retirer en plus, c'est le chiffre a bruler si on veut le bruler. */
      fraisRetraitsCumules: fmt(game.fraisCumules || ethers.BigNumber.from(0)),
      /* Ce qui attend d'etre brule, ce qui l'a deja ete, et les preuves. */
      aBruler: fmt(game.aBruler()),
      dejaBrule: fmt(game.brule || ethers.BigNumber.from(0)),
      brulages: (game.brulages || []).slice(0, 10),
      adresseBrulage: cfg.BURN_ADDRESS,
      /* Le compte du mois : le seul endroit qui reponde a « le casino a-t-il
         gagne de l argent ». Les depots n y sont PAS un gain. */
      comptes: game.comptes(qs2.get('mois') || null),
      tunnel: game.tunnelJours(14),
      moisConnus: game.moisConnus(),
      players: game.players.size, vault: cfg.VAULT_ADDRESS || null,
      /* ---- LE COFFRE DES PARIS, A PART ----
         En $SWOGEBET, avec sa propre solvabilite : ce qu'il contient, ce
         qu'il doit (soldes des paris + bons non presentes), les paris en
         cours et ce qu'ils peuvent couter. Rien de tout ca n'entre dans les
         chiffres $SWOGE ci-dessus. */
      betVault: await (async () => {
        const bd2 = game.betOwedBreakdown();
        const pot2 = chainBet.suitLesRetraits() ? await chainBet.vaultPot() : null;
        const enCours = game.parisEnCours(40);
        const surplus2 = pot2 && pot2.gt(bd2.total) ? pot2.sub(bd2.total) : ethers.BigNumber.from(0);
        return {
          vault: cfg.BET_VAULT_ADDRESS || null, token: cfg.SWOGEBET_TOKEN,
          pot: fmt(pot2), owed: fmt(bd2.total), owedBalances: fmt(bd2.balances),
          owedBons: fmt(bd2.bons), joueurs: bd2.joueurs,
          surplus: fmt(pot2 ? surplus2 : null),
          /* Le pire cas des paris en cours en $SWOGEBET : si tout gagne, le
             coffre doit encore ca en plus de ce qu'il doit deja. */
          engageBet: enCours.parJeton.swogebet.engage,
          couvreTout: pot2 ? pot2.gte(bd2.total.add(ethers.utils.parseUnits(String(enCours.parJeton.swogebet.engage), cfg.DECIMALS))) : null,
          enCours,
          /* Les depots SOL/USDT/ETH (bet_depot.js) : ce qui est arrive au coffre, ce qui a ete
             credite, et le frais garde — deja DANS le surplus ci-dessus (pot − du). */
          depotsRelay: (() => { try { return betDepot().etat(); } catch (e) { return null; } })(),
        };
      })(),
    }, null, 2));
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    game: 'swoge-pusher', players: game.players.size, coins: table.coins.size,
    serverSeedHash: game.serverSeedHash, vault: cfg.VAULT_ADDRESS || null,
    signer: chain.signerAddress || null,
  }));
 } catch (e) {
  // An HTTP route must NEVER crash the game server.
  console.warn('[http] handler error:', e.message);
  try { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: e.message })); } catch (_) {}
 }
});
// last-resort guards so nothing can take the process down
/* Une exception non rattrapee etait SEULEMENT affichee. Personne ne lit les
   journaux d'un serveur qui repond encore : elle n'apprenait donc rien a
   personne. On la compte, et /health la rapporte. On ne tue pas le processus
   pour autant — un serveur de jeu qui survit a une exception isolee vaut mieux
   qu'un serveur qui redemarre et coupe toutes les parties en cours. */
process.on('unhandledRejection', (e) => {
  console.warn('[unhandledRejection]', e && e.message);
  sante.noteIncident('rejet', e && e.message);
});
process.on('uncaughtException', (e) => {
  /* ---- NE PAS SURVIVRE A UN PORT OCCUPE ----
   *
   * Laisser vivre le processus est le bon choix pour une exception isolee au
   * milieu d'une manche. Ca ne l'est PAS pour une erreur d'ecoute : le serveur
   * n'ecoute alors sur rien et reste en vie comme un processus en bonne sante
   * qui ne sert personne. Sur l'hebergeur, c'est la silhouette d'un
   * deploiement « reussi » qui ne repond a aucun joueur.
   *
   * Le test se fait ICI et pas sur `server.on('error')` : `ws` pose son propre
   * ecouteur d'erreur sur le meme serveur, il passe AVANT, et il releve —
   * l'exception arrive donc au processus sans que le notre ait ete appele.
   * Mesure faite : deux ecouteurs, et seul le premier compte.
   *
   * Trouve en enchainant des tests : un serveur orphelin gardait le port, le
   * suivant echouait en silence, et l'attente d'un port qui ne s'ouvrirait
   * jamais passait pour un test qui rame. */
  if (e && (e.code === 'EADDRINUSE' || e.code === 'EACCES') &&
      /listen/i.test(String(e.message || ''))) {
    console.error(`\n[fatal] impossible d ecouter sur le port ${cfg.PORT} : ` +
                  (e.code === 'EADDRINUSE' ? 'il est deja pris par un autre processus.'
                                           : 'permission refusee.') +
                  '\n        Ce serveur ne peut rien servir : il s arrete plutot que de faire semblant.\n');
    process.exit(1);
  }
  console.warn('[uncaughtException]', e && e.message);
  sante.noteIncident('exception', e && e.message);
});
/* Une limite de charge explicite. Par defaut `ws` accepte cent megaoctets par
   message : n'importe qui pouvait faire allouer cent megaoctets au serveur
   avec un seul envoi. Deux cent cinquante-six kilo-octets couvrent largement
   le plus gros message legitime — une photo de profil de 32 Ko encodee. */
const wss = new WebSocketServer({ server, maxPayload: 256 * 1024 });

/* ---- battement de coeur ----
 * Une connexion WebSocket qui ne dit rien pendant plusieurs minutes est
 * fermee par les intermediaires (Railway, proxys mobiles, box). La plupart
 * des jeux parlent sans arret, mais pas le Connect 4 : entre deux coups il
 * peut s'ecouler quarante-cinq secondes de silence complet, et une table qui
 * attend un adversaire ne dit rien du tout. Le joueur se retrouvait alors
 * deconnecte en pleine partie et on lui redemandait son portefeuille.
 *
 * Le ping est celui du PROTOCOLE, pas un message applicatif : le navigateur y
 * repond tout seul, sans une ligne cote client, et rien n'apparait dans le
 * jeu. Un client qui ne repond pas a deux tours est ferme franchement plutot
 * que laisse en zombie.
 */
/* ---- combien de monde ----
 * `enLigne` compte les JOUEURS identifies, pas les sockets : un joueur qui a
 * la page ouverte dans deux onglets reste un joueur, et un visiteur qui n'a
 * pas encore signe n'en est pas un. `total` est le nombre de comptes jamais
 * crees. Les deux chiffres partent ensemble parce qu'ils ne se lisent bien
 * qu'ensemble : « 7 en ligne » ne dit rien sans « sur 1 240 ».
 */
function compte() {
  let enLigne = 0;
  for (const set of byAddr.values()) {
    for (const ws of set) if (ws.readyState === 1) { enLigne++; break; }
  }
  return { type: 'joueurs', enLigne, total: game.players.size };
}
/* Une diffusion groupee : dix connexions en une seconde ne doivent pas
   declencher dix messages a tout le monde. */
let compteT = null;
function diffuseCompte() {
  if (compteT) return;
  compteT = setTimeout(() => { compteT = null; broadcast(compte()); }, 1200);
}
// et un rappel regulier, pour les onglets ouverts depuis longtemps
const compteInterval = setInterval(() => broadcast(compte()), 60000);
/* Les images de Studio rangees sur le volume : effacees apres STUDIO_FICHIERS_JOURS (7). */
const studioFichiersInterval = setInterval(() => { const n = studioFichiers.menage(); if (n) console.log('[studio] ' + n + ' image(s) effacee(s)'); }, 60 * 60 * 1000);
if (studioFichiersInterval.unref) studioFichiersInterval.unref();
/* Les voix off et musiques du Studio (studio_son.js) : effacees apres 48 h. */
const studioSonInterval = setInterval(() => { const n = studioSon.menage(); if (n) console.log('[studio son] ' + n + ' fichier(s) efface(s)'); }, 60 * 60 * 1000);
if (studioSonInterval.unref) studioSonInterval.unref();

/* Les fiches qui n'ont jamais rien fait quittent aussi la memoire. Elles ne
   sont deja plus ecrites sur le disque ; les garder en RAM laisserait quand
   meme un script les empiler jusqu'a l'etouffement. Les adresses connectees
   sont protegees : retirer la fiche de quelqu'un qui est devant son ecran lui
   reprendrait son credit d'essai au milieu de sa visite. */
/* ------------------------------------------------- la rotation de la graine
 *
 * On regarde toutes les dix minutes plutot que de programmer un rendez-vous a
 * la semaine : le serveur redemarre a chaque deploiement, et un rendez-vous
 * lointain ne survivrait a aucun d'eux. Si une main est en cours, on repasse
 * plus tard — mieux vaut tourner avec une heure de retard que couper une
 * manche en deux et la rendre invérifiable.
 */
/* Toutes les heures on regarde s'il est temps ; le rendez-vous quotidien ne
   survivrait a aucun redeploiement. */
let derniereSauvegarde = 0;
const backupInterval = setInterval(() => {
  if (!cfg.TG_BACKUP_CHAT_ID && !cfg.TG_CHAT_ID) return;
  if (Date.now() - derniereSauvegarde < cfg.BACKUP_HEURES * 3600000) return;
  derniereSauvegarde = Date.now();
  sauvegarde('quotidienne');
}, 3600000);

/* Le prix du classement se verse quand le mois a TOURNE, une seule fois. On
   regarde toutes les dix minutes : un rendez-vous au 1er a minuit ne
   survivrait pas au premier redeploiement, et le mois precedent ne bouge
   plus — le verser avec une heure de retard ne change rien pour personne. */
const prixInterval = setInterval(() => {
  try {
    const d = new Date(); d.setMonth(d.getMonth() - 1);
    const passe = require('./game').Game.moisCle(d);
    if (!game.compta || !game.compta[passe]) return;
    if (game.prixVerses && game.prixVerses[passe]) return;
    const r = game.verseClassement(passe);
    persist();
    console.log(`[prix] classement ${passe} : ${r.total} $SWOGE a ${r.gagnants.length} joueurs`);
    tg.notify(`🏆 <b>${passe} leaderboard paid out</b>\n` +
      `<b>${fmtAmt(String(r.total))} $SWOGE</b> shared between the top ${r.gagnants.length} — ` +
      `1% of everything the house made last month.\n` +
      r.gagnants.slice(0, 3).map((g, i) =>
        `${['🥇', '🥈', '🥉'][i]} ${g.name} — ${fmtAmt(String(g.prix))}`).join('\n') +
      `\n\nThis month's pot is already growing. Play to climb.`);
    r.gagnants.forEach((g) => toAddr(g.address, { type: 'balance', balance: game.balanceStr(g.address) }));
  } catch (e) {
    if (!/already paid|nothing to share/.test(e.message)) console.warn('[prix]', e.message);
  }
}, 600000);

/* Le prix du MONDE se verse quand le MOIS a tourne — le meme calendrier que
   le classement du casino. Deux calendriers dans un seul jeu, c'est un de
   trop : le joueur retiendrait l'un et raterait l'autre. On regarde toutes
   les dix minutes plutot que de poser un rendez-vous au 1er a minuit, qui ne
   survivrait pas au premier redeploiement. */
const prixMondeInterval = setInterval(() => {
  try {
    const G = require('./game').Game;
    const d = new Date(); d.setMonth(d.getMonth() - 1);
    const passe = G.moisCle(d);
    if (game.prixMondeVerses && game.prixMondeVerses[passe]) return;
    const r = game.verseMonde(passe);
    if (!r.gagnants.length) return;
    persist();
    console.log(`[prix] monde ${passe} : ${r.total} or a ${r.gagnants.length} personnages`);
    tg.notify(`⚔️ <b>${passe} realm leaderboard paid out</b>\n` +
      `<b>${r.total} gold</b> shared between the top ${r.gagnants.length} living characters.\n` +
      r.gagnants.slice(0, 3).map((g, i) =>
        `${['🥇', '🥈', '🥉'][i]} ${g.name || g.address.slice(0, 8)} (${g.skin}) — ${g.gold} gold`).join('\n') +
      `\n\nDie and you drop off the board. Climb again.`);
  } catch (e) {
    if (!/already paid/.test(e.message)) console.warn('[prix monde]', e.message);
  }
}, 600000);

const graineInterval = setInterval(() => {
  try {
    const age = Date.now() - (game.graineDepuis || 0);
    if (age < cfg.FAIRNESS_ROTATE_HOURS * 3600000) return;
    const r = game.tourneGraine();          // jette si une main tourne encore
    persist();
    console.log(`[equite] graine tournee, ${r.revelee.n} manche(s) revelees : ${r.revelee.h.slice(0, 16)}…`);
    tg.notify(`🎲 <b>Seed rotated — you can now verify</b>\n` +
              `The previous server seed is public. Recompute any of the ` +
              `<b>${r.revelee.n}</b> rounds played under it and check we did not touch a thing.\n` +
              `<a href="${cfg.PUBLIC_URL || ''}/fairness">the seeds and the formulas ↗</a>`);
  } catch (e) {
    /* Une main en cours n'est pas une erreur : on redemande dans dix minutes. */
    if (!/hand\(s\) still running/.test(e.message)) console.warn('[equite]', e.message);
  }
}, 600000);

/* Les montees de niveau, ramassees deux fois par seconde. On ne les annonce
   pas depuis le coeur d'une manche : une fenetre qui s'ouvre pendant que la
   bille tombe couvre le jeu au pire moment. */
const niveauInterval = setInterval(() => {
  /* ---- « ton filleul vient de te rapporter » ----
   *
   * Sans ca, l'ecran d'invitation se consulte une fois puis s'oublie : les
   * gains murissent en silence, et rien ne rappelle jamais qu'inviter paie.
   * Une note par filleul et par jour, deja limitee a la source.
   *
   * On renvoie l'etat COMPLET du parrainage avec, pour que l'ecran se
   * rafraichisse d'un coup s'il est ouvert. */
  for (const g of game.gainsParrainRecents()) {
    try {
      toAddr(g.parrain, { type: 'referral', ...game.parrainage(g.parrain),
                          rapporte: g.filleul || 'A friend' });
    } catch (e) {}
  }

  const m = game.montéesRecentes();
  for (const x of m) {
    toAddr(x.addr, { type: 'levelUp', niveau: x.a, palier: x.palier,
                     nouveauPalier: x.nouveauPalier, profil: game.niveau(x.addr) });
    /* Le canal n'est prevenu que pour un PALIER franchi : cent annonces de
       niveau par jour ne se lisent plus, dix passages de palier se fetent. */
    if (x.nouveauPalier && x.a >= 20) {
      const p = game._p(x.addr);
      const legende = `⬆️ <b>${p.name} reached ${x.palier}</b> — level ${x.a}\n` +
                `${fmtAmt(String(Math.round(require('./game').Game.volumePour(x.a))))} $SWOGE wagered for life. ` +
                `Only a handful will ever see level 100.`;
      /* AVEC SON VISAGE. Un palier franchi est la seule chose du jeu qui se
         merite sur la duree ; annonce en texte nu, ca ressemble a un journal
         systeme. Avec la tete du joueur, ca ressemble a quelqu'un.
       *
         L'image est celle qu'il a televersee, sinon son badge de palier. Elle
         est prise par son ADRESSE PUBLIQUE — la meme que sert la page de
         profil — donc Telegram va la chercher tout seul, sans qu'on ait a
         charger un fichier depuis le disque.
       *
         `notifyPhoto` retombe sur le texte si Telegram refuse l'image : les
         badges sont en WEBP, que sendPhoto n'accepte pas toujours. Une annonce
         sans photo vaut mieux que pas d'annonce. */
      let image = null;
      try {
        image = require('./profilpage').urlVisage({
          adresse: String(x.addr).toLowerCase(), photo: !!p.photo, visage: p.visage,
        });
      } catch (e) {}
      tg.notifyPhoto(image, legende);
    }
  }
}, 500);

const purgeInterval = setInterval(() => {
  try {
    const n = game.purge(new Set(byAddr.keys()));
    if (n) console.log(`[purge] ${n} fiche(s) vide(s) retiree(s) de la memoire`);
  } catch (e) { console.warn('[purge]', e && e.message); }
}, 3600000);

const PING_MS = 25000;
const battement = setInterval(() => {
  for (const ws of clients) {
    if (ws.vivant === false) { try { ws.terminate(); } catch (e) {} continue; }
    ws.vivant = false;
    try { ws.ping(); } catch (e) {}
  }
}, PING_MS);

wss.on('connection', (ws) => {
  ws.addr = null;
  ws.vivant = true;
  ws.on('pong', () => { ws.vivant = true; });
  ws.nonce = crypto.randomBytes(16).toString('hex'); // login challenge
  clients.add(ws);
  send(ws, {
    type: 'hello',
    loginNonce: ws.nonce,
    serverSeedHash: game.serverSeedHash,
    dropCost: cfg.DROP_COST, minWithdraw: cfg.MIN_WITHDRAW,
    vault: cfg.VAULT_ADDRESS || null, token: cfg.SWOGE_TOKEN, chainId: cfg.CHAIN_ID,
    /* Le coffre des paris, en $SWOGEBET : la page des paris depose et retire
       la, et nulle part ailleurs. `null` tant qu'il n'est pas deploye. */
    betVault: cfg.BET_VAULT_ADDRESS || null, betToken: cfg.SWOGEBET_TOKEN,
    betMinWithdraw: cfg.BET_MIN_WITHDRAW,
    jackpot: game.jackpotStr(), leaderboard: game.leaderboard(cfg.LEADERBOARD_SIZE),
    joueurs: compte(),
    /* Les salles a ecran partent avec le bonjour et non avec l'entree dans le
       monde : elles sont dans le HALL, et l'on peut y entrer sans jamais
       aller se battre.
       Le contenu vient de `filSalles`, le meme constructeur que la diffusion :
       une page qui arrive et une page deja ouverte doivent voir la meme
       chose, sinon la salle est juste quand on recharge et fausse quand on ne
       recharge pas. `cinemas` y est encore, en accommodation datee — voir
       `filSalles`. */
    ...filSalles(),
    // les tables qui attendent, pour que la pastille soit juste avant meme
    // que le joueur se connecte
    duels: game.duelLobby(null), duelsEnCours: game.duelsEnCours(null),
    /* Les phrases viennent du SERVEUR : une liste ecrite en dur dans la page
       finirait par diverger de celle qui est acceptee, et le joueur cliquerait
       sur des boutons refuses sans comprendre pourquoi. */
    phrases: cfg.PHRASES, phraseMax: cfg.PHRASE_MAX,
    // l'explorateur, pour que l'historique puisse pointer vers la transaction
    explorer: cfg.EXPLORER,
  });

  game.noteTunnel('pages');            // une page de plus s'est ouverte
  ws.on('message', async (buf) => {
    if (!autorise(ws)) return;
    let m; try { m = JSON.parse(buf); } catch { return; }
    try {
      if (m.type === 'login') {
        // client signs exactly this message with their wallet
        const expected = `SWOGE Pusher login\nnonce: ${ws.nonce}`;
        if (m.message !== expected) return send(ws, { type: 'error', error: 'bad login message' });
        const rec = chain.verifyLogin(m.message, m.signature);
        if (!rec) return send(ws, { type: 'error', error: 'bad signature' });
        attacher(ws, rec); diffuseCompte();
        if (m.name) game.setName(rec, m.name);
        if (m.tgId) game.linkTelegram(rec, m.tgId); // map Telegram id → account for the Adsgram reward postback
        /* Nouveau joueur ? On regarde AVANT d'accorder le bonus : `grantWelcome`
           rend 0 aussi bien pour un habitue que pour un nouveau venu le jour ou
           le bonus vaudrait zero. La question posee est « est-ce sa premiere
           arrivee », pas « a-t-il touche quelque chose ». */
        game.noteTunnel('connexions', rec);
        const nouveau = !game._p(rec).welcomeGranted;
        if (nouveau) game.noteTunnel('nouveaux', rec);
        const welcome = game.grantWelcome(rec);      // one-time demo credit for a brand-new player
        if (welcome > 0) persistSoon();
        if (nouveau && cfg.NOTIFY_NEW_PLAYER) {
          const n = game.players.size;
          tg.notifyPhoto(cfg.NEW_PLAYER_IMAGE,
            `🐕 <b>New swoler</b>\n${game._p(rec).name} just joined the gym\n` +
            `That makes <b>${n.toLocaleString('en-US')}</b> player${n > 1 ? 's' : ''} on $SWOGE`);
        }
        return send(ws, charge(ws, rec, { welcomeGranted: welcome }));
      }

      /* Reprise de session : le jeton remplace la signature. C'est ce qui evite
         de refaire tout le chemin de connexion a chaque changement de page —
         telecharger le SDK, reveiller la session distante, resigner. Un jeton
         faux, perime ou bricole est simplement refuse, et la page retombe sur
         la connexion normale. */
      if (m.type === 'resume') {
        const rec = session.lire(game.sessionSecret, m.token);
        if (!rec) return send(ws, { type: 'resumeFailed' });
        attacher(ws, rec); diffuseCompte();
        if (m.tgId) game.linkTelegram(rec, m.tgId);
        return send(ws, charge(ws, rec, { resumed: true }));
      }

      // le hall et l'observation d'une table sont publics : on peut regarder
      // jouer avant de se connecter
      if (m.type === 'pokerLobby') return send(ws, { type: 'pokerLobby', tables: poker.lobby() });
      if (m.type === 'pokerWatch') {
        const id = String(m.table || '');
        if (!poker.tables.has(id)) return send(ws, { type: 'error', error: 'table inconnue' });
        ws.pokerTable = id;
        return send(ws, { type: 'poker', table: id, snapshot: poker.snapshot(id, ws.addr),
                          balance: ws.addr ? game.balanceStr(ws.addr) : null });
      }
      if (m.type === 'pokerUnwatch') { ws.pokerTable = null; return; }

      /* Regarder un duel, comme on regarde une table de poker : c'est PUBLIC,
         et ca ne demande pas d'etre connecte. Un visiteur qui tombe sur le
         site doit pouvoir voir qu'il s'y passe quelque chose avant d'avoir
         branche quoi que ce soit. */
      if (m.type === 'duelWatch') {
        const id = String(m.id || '');
        const etat = game.duelEtat(id, Date.now());
        if (!etat) return send(ws, { type: 'error', error: 'that duel is over' });
        ws.duelWatch = id;
        /* Une partie deja jouee se regarde encore quelques minutes : on dit
           alors la verite tout de suite, plutot que d'annoncer « en cours »
           un plateau qui ne bougera plus jamais. */
        return send(ws, { type: 'duelWatch', match: etat, fini: etat.phase === DUEL_FINIE });
      }
      if (m.type === 'duelUnwatch') { ws.duelWatch = null; return; }
      /* Se taire : le choix vaut pour la socket, donc pour l'onglet ouvert.
         Meme toutes faites, quinze phrases d'affilee agacent, et il faut
         pouvoir les couper sans quitter la partie. */
      if (m.type === 'duelMute') { ws.duelMute = !!m.on; return send(ws, { type: 'duelMute', on: ws.duelMute }); }
      if (m.type === 'duelsEnCours')
        return send(ws, { type: 'duelsTous', tables: game.duelLobby(null),
                          enCours: game.duelsEnCours(null) });

      /* ---- LE TABLEAU DES COTES EST PUBLIC ----
         Il est lu AVANT la porte d'authentification, volontairement. Un
         visiteur qui arrive doit pouvoir regarder les matchs et les cotes
         sans avoir branche quoi que ce soit — demander de se connecter pour
         voir un tableau d'affichage, c'est demander de payer pour lire le
         menu. Poser un pari, en revanche, est de l'autre cote de la porte. */
      // ---- les paris sportifs ----
      if (m.type === 'parisListe') {
        /* cette socket montre les cotes : elle recevra la liste a nouveau
           quand le catalogue change (`parisListeCommun`, 11/10/2026) */
        ws.parisListe = true;
        return send(ws, parisListePour(ws, parisListeCommun(Date.now())));
      }

      if (!ws.addr) return send(ws, { type: 'error', error: 'login required' });

      if (m.type === 'drop') {
        if (!game.canDrop(ws.addr)) return send(ws, { type: 'need_deposit', balance: game.balanceStr(ws.addr) });
        // Table full → refuse WITHOUT charging, so a big queued batch drains as
        // room frees instead of burning $SWOGE on coins that never appear.
        if (table.coins.size >= cfg.TABLE.maxCoins) return send(ws, { type: 'table_full' });
        const res = game.drop(ws.addr);
        if (res === null) return;
        const id = table.dropCoin(ws.addr, game._p(ws.addr).name, res.value);
        if (id === null) { game.refund(ws.addr); return send(ws, { type: 'table_full', balance: game.balanceStr(ws.addr) }); }
        // progressive jackpot hit → tell the winner + announce to everyone
        if (res.jackpotWon && res.jackpotWon.gt(0)) {
          const amt = ethers.utils.formatUnits(res.jackpotWon, cfg.DECIMALS);
          toAddr(ws.addr, { type: 'jackpot', amount: amt, balance: game.balanceStr(ws.addr) });
          broadcast({ type: 'jackpotWin', name: game._p(ws.addr).name, amount: amt, jackpot: game.jackpotStr() });
          persistSoon();
          tg.notify(`🎰 <b>JACKPOT WON!</b>\n${game._p(ws.addr).name} just hit <b>${fmtAmt(amt)} $SWOGE</b> 🎉`);
        }
        return send(ws, { type: 'balance', balance: game.balanceStr(ws.addr) });
      }
      if (m.type === 'spin') {
        // SWOGE Smash: 1 spin = SPIN_COST $SWOGE, provably-fair, RTP 50%.
        // Shares the exact same balance as the Pusher (same game.players map).
        const r = game.spin(ws.addr, m.bet, m.jeton);
        if (r === null) return send(ws, { type: 'need_deposit', balance: game.balanceStr(ws.addr) });
        if (r.error) return send(ws, { type: 'error', error: r.error });
        persistSoon();
        // Une manche $SWOGEBET ne nourrit pas le classement (game._manche) ;
        // elle s'annonce, dans SON jeton (11/10/2026). game.spin ne rend pas
        // le jeton : on passe celui que le moteur a retenu (Game.jetonMise).
        notifyTableWin(ws.addr, 'smash', { net: r.payout - r.bet, staked: r.bet,
                                           payout: r.payout, note: `${r.mult}×` }, Game.jetonMise(m.jeton));
        return send(ws, { type: 'spinResult', mult: r.mult, payout: r.payout, bet: r.bet,
                          jeton: m.jeton === 'swogebet' ? 'swogebet' : 'swoge',
                          balance: game.balanceStr(ws.addr), betBalance: game.betBalanceStr(ws.addr), fairness: game.fairness(ws.addr) });
      }
      if (m.type === 'rouletteSpin') {
        // SWOGE Roulette : roue europeenne 0-36, provably-fair, meme solde partage.
        // L'adresse est TOUJOURS ws.addr (jamais une adresse lue dans m) ; le serveur
        // revalide la legalite de chaque pari et le coffre a chaque geste.
        const r = game.rouletteSpin(ws.addr, m.paris, m.jeton);
        if (r === null) return send(ws, { type: 'need_deposit', balance: game.balanceStr(ws.addr) });
        if (r.error) return send(ws, { type: 'error', error: r.error });
        persistSoon();
        notifyTableWin(ws.addr, 'roulette', { net: r.payout - r.totalBet, staked: r.totalBet,
                                              payout: r.payout, note: `#${r.numero}` }, Game.jetonMise(m.jeton));
        return send(ws, { type: 'rouletteResult', numero: r.numero, paris: r.paris, totalBet: r.totalBet, payout: r.payout,
                          jeton: m.jeton === 'swogebet' ? 'swogebet' : 'swoge',
                          balance: game.balanceStr(ws.addr), betBalance: game.betBalanceStr(ws.addr), fairness: game.fairness(ws.addr) });
      }
      if (m.type === 'volcanoSpin' || m.type === 'volcanoBuyBonus') {
        // SWOGE Spin (Volcano). Server-authoritative, provably fair, RTP ~70%.
        // Shares the same balance as every other game.
        try {
          const r = m.type === 'volcanoSpin' ? game.volcanoSpin(ws.addr, m.bet, m.jeton) : game.volcanoBuyBonus(ws.addr, m.bet, m.jeton);
          if (r.error) return send(ws, { type: 'need_deposit', balance: game.balanceStr(ws.addr) });
          persistSoon();
          /* Le Buy Bonus coute la mise x VOLCANO_BONUS_COST_MULT (33) : le
             benefice se compte sur ce COUT (r.cost), pas sur la mise de base.
             Relecture du 12/10/2026 : « won +300 · Stake 10 · returned 310 »
             partait pour un bonus paye 330 (perte reelle de -20) ; sur 20 000
             bonus simules (volcano.runBonus) au seuil de production 500, 71 %
             des annonces a partir de la mise 500 etaient des pertes. Correction
             voulue du texte $SWOGE du seul Buy Bonus : mise = cout, une perte ne
             s annonce plus. Un tour normal n a pas de `cost` : inchange. */
          const engage = r.cost || r.bet;
          notifyTableWin(ws.addr, 'spin', { net: r.payout - engage, staked: engage, payout: r.payout,
                                            note: r.cost ? 'bonus bought' : undefined }, r.jeton);
          send(ws, { type: 'volcanoResult', ...r });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'bj_bet' || m.type === 'bj_hit' || m.type === 'bj_stand' || m.type === 'bj_double' || m.type === 'bj_insure') {
        // SWOGE Blackjack — same shared balance, provably-fair, server-authoritative.
        try {
          let st;
          if (m.type === 'bj_bet') st = game.bjBet(ws.addr, m.amount, m.annexes, m.jeton);
          else if (m.type === 'bj_insure') st = game.bjInsure(ws.addr, m.amount);
          else if (m.type === 'bj_hit') st = game.bjHit(ws.addr);
          else if (m.type === 'bj_stand') st = game.bjStand(ws.addr);
          else st = game.bjDouble(ws.addr);
          persistSoon();
          /* La mise engagee vaut le double quand la main a ete doublee : sans
             ca l'annonce compterait la seconde mise comme du benefice. Les
             paris annexes entrent dans le meme compte — un 21+3 a cent fois la
             mise est precisement ce que la table a envie de voir passer, et
             l'annoncer sans sa mise en gonflerait le net. */
          if (st.stage === 'done') {
            const a = st.annexes || {};
            const miseAnn = (a.pp ? a.pp.mise : 0) + (a.tp ? a.tp.mise : 0) + (a.ins ? a.ins.mise : 0);
            const gainAnn = (a.pp ? a.pp.gain : 0) + (a.tp ? a.tp.gain : 0) + (a.ins ? a.ins.gain : 0);
            const engage = (st.doubled ? st.bet * 2 : st.bet) + miseAnn;
            const rendu = st.payout + gainAnn;
            notifyTableWin(ws.addr, 'bj', { net: rendu - engage, staked: engage,
                                            payout: rendu, note: st.result }, st.jeton);
          }
          send(ws, { type: 'bj', state: st });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      /* Robinet de developpement : 1000 $SWOGE a la demande, sans limite.
         C'est exactement ce dont un joueur a besoin pour "gagner a tous les
         coups", et il ne tenait qu'a une variable d'environnement. Il est
         desormais IMPOSSIBLE de l'ouvrir sur un serveur relie a la chaine :
         des qu'un coffre ou un signataire est configure, l'argent est reel et
         le robinet reste ferme quoi que dise DEV_FAUCET. */
      if (m.type === 'devCredit') {
        if (!FAUCET_OK) return send(ws, { type: 'error', error: 'disabled' });
        game.creditDeposit({ player: ws.addr, amount: require('ethers').ethers.utils.parseUnits('1000', cfg.DECIMALS), tx: 'dev:' + Date.now() + Math.random() });
        /* Les deux soldes : un pari se joue en $SWOGEBET, et un robinet qui ne
           servirait que du $SWOGE laisserait la page des paris sans rien a
           essayer. Meme garde (FAUCET_OK), meme montant. */
        game.creditBetDeposit({ player: ws.addr, amount: require('ethers').ethers.utils.parseUnits('1000', cfg.DECIMALS), tx: 'devb:' + Date.now() + Math.random() });
        return send(ws, { type: 'balance', balance: game.balanceStr(ws.addr), betBalance: game.betBalanceStr(ws.addr) });
      }
      if (m.type === 'setClientSeed') { game.setClientSeed(ws.addr, m.seed); return send(ws, { type: 'fairness', fairness: game.fairness(ws.addr) }); }
      if (m.type === 'claimQuest') {
        try {
          const reward = game.claimQuest(ws.addr, m.id);
          persistSoon();
          send(ws, { type: 'questClaimed', id: m.id, reward, balance: game.balanceStr(ws.addr),
                     quests: game.questState(ws.addr), niveau: game.niveau(ws.addr),
                     attente: game.enAttente(ws.addr) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      /* Les touches. Aucune reponse : c'est une statistique, pas une action —
         un accuse de reception doublerait le trafic pour rien. */
      if (m.type === 'tap') { game.noteTaps(m.taps); return; }

      /* ---- LE MARCHE ----
       *
       * Quatre messages, et chacun renvoie la VITRINE a jour plutot qu'un
       * simple accuse : une annonce peut disparaitre entre l'affichage et le
       * clic — quelqu'un d'autre l'a achetee — et la page doit le voir tout
       * de suite au lieu de proposer un bouton mort. */
      if (m.type === 'market') {
        return send(ws, { type: 'market', ...game.marcheListe(ws.addr, m.season) });
      }
      if (m.type === 'marketSell' || m.type === 'marketCancel' || m.type === 'marketBuy') {
        let r = null, err = null;
        try {
          /* ---- TROIS FACONS DE VENDRE, UN SEUL MESSAGE ----
           * `oeuf` ou `fam` a la place de `item` : le reste du chemin est le
           * meme — meme sequestre, meme vitrine, memes cinq pour cent. Un
           * message par nature de bien aurait voulu dire trois fois « et
           * n'oublie pas de renvoyer la vitrine ». */
          if (m.type === 'marketSell') {
            r = m.oeuf ? game.marcheVendOeuf(ws.addr, m.oeuf, m.price)
              : m.fam ? game.marcheVendFamilier(ws.addr, m.fam, m.price)
              : game.marcheVend(ws.addr, m.item, m.price, m.qty);
          }
          else if (m.type === 'marketCancel') r = game.marcheAnnule(ws.addr, m.id);
          else r = game.marcheAchete(ws.addr, m.id);
        } catch (e) { err = e.message; }
        if (!err) persistSoon();
        /* Une ligne fermee par un ACHAT s'annonce comme une ligne fermee par
           un coffre : c'est le meme exploit, et le canal ne doit pas laisser
           croire que seul le hasard y mene. */
        /* L'annonce de la LIGNE seule : un achat au marche n'est pas un
           tirage, il n'a ni coffre ni numero d'emission a annoncer. */
        if (r && r.ligne) annonceSure('ligne', () => annonceLigne(r.ligne, boutique.item(r.item)));
        /* ---- ET ON PREVIENT LE VENDEUR ----
         *
         * La reponse ci-dessous part vers `ws`, c'est-a-dire l'ACHETEUR, et
         * vers lui seul. Le vendeur, lui, ne recevait rien : ni son solde, ni
         * un mot, ni la fermeture de son annonce. Le hall du Puissance 4, les
         * duels, la reserve de staking et le bandeau des gains sont tous
         * diffuses ; la seule table ou l'on echange de l'argent reel, non.
         *
         * On lui POUSSE la vente et son nouveau solde. On ne lui pousse pas la
         * vitrine : elle depend de la saison qu'IL regarde, et lui envoyer
         * celle de l'acheteur lui changerait d'onglet sous les doigts. Sa page
         * la redemande elle-meme si elle est ouverte. */
        if (!err && r && r.vente) {
          toAddr(r.vente.vendeur, { type: 'marketSold', vente: r.vente,
                                    balance: game.balanceStr(r.vente.vendeur) });
        }
        /* ---- ET TOUT LE MONDE APPREND QUE LA LIGNE EST PARTIE ----
         *
         * Le commentaire au-dessus des quatre messages promet qu'« une annonce
         * peut disparaitre entre l'affichage et le clic — quelqu'un d'autre l'a
         * achetee — et la page doit le voir tout de suite au lieu de proposer
         * un bouton mort ». Le seul retour reellement implemente etait l'erreur
         * « this listing no longer exists », c'est-a-dire APRES le clic sur le
         * bouton mort.
         *
         * Un entier et un identifiant : c'est assez pour retirer la ligne, et
         * assez peu pour le diffuser a chaque vente sans y penser. Diffuser la
         * vitrine entiere aurait coute cent fois plus pour la meme chose. */
        if (!err && r && r.vente) {
          broadcast({ type: 'marketGone', id: r.vente.id, reste: r.vente.reste });
        }
        return send(ws, { type: 'market', ...game.marcheListe(ws.addr, m.season),
                          fait: r || undefined, error: err || undefined,
                          balance: game.balanceStr(ws.addr),
                          /* Vendre ou acheter un animal change le coffre a
                             oeufs et l'enclos. On les renvoie AVEC la vitrine :
                             les laisser se rafraichir chacun de leur cote
                             montrerait un familier qu'on vient de vendre
                             encore assis dans son enclos. */
                          coffreOeufs: game.oeufsDuCoffre(ws.addr),
                          familiers: game.familiersDe(ws.addr),
                          ...(r && !err ? game.boutiqueEtat(ws.addr, m.season) : {}) });
      }
      /* ---- LE RACHAT INSTANTANE ----
       *
       * Meme forme que le marche, et pour la meme raison : la reponse renvoie
       * l'etat de la boutique, pas un simple « c'est fait ». Un rachat fait
       * bouger trois choses a la fois — le solde, l'inventaire et le nombre
       * d'exemplaires en circulation — et la planche doit les voir ensemble,
       * sans quoi elle afficherait un plafond faux jusqu'au prochain clic. */
      if (m.type === 'buyback') {
        let r = null, err = null;
        try { r = game.boutiqueRachat(ws.addr, m.item, m.qty); }
        catch (e) { err = e.message; }
        if (!err) persistSoon();
        return send(ws, { type: 'buyback', fait: r || undefined, error: err || undefined,
                          balance: game.balanceStr(ws.addr),
                          ...(r && !err ? game.boutiqueEtat(ws.addr, m.season) : {}) });
      }
      if (m.type === 'quests') return send(ws, { type: 'quests', quests: game.questState(ws.addr),
                                                parfait: game.parfaitEtat(ws.addr),
                                                attente: game.enAttente(ws.addr) });
      /* LA JOURNEE PARFAITE. Un message a part et pas un effet de bord de la
         derniere quete reclamee : le coffre doit partir sur un geste, pour
         qu'on le voie s'ouvrir. */
      if (m.type === 'perfectDay') {
        try {
          const r = game.reclameParfait(ws.addr);
          persistSoon();
          if (r.gagne) notifyCoffre(ws.addr, r.gagne);
          return send(ws, { type: 'perfectDay', ...r, parfait: game.parfaitEtat(ws.addr),
                            niveau: game.niveau(ws.addr), balance: game.balanceStr(ws.addr),
                            ...(r.gagne ? game.boutiqueEtat(ws.addr, r.gagne.saison) : {}),
                            attente: game.enAttente(ws.addr) });
        } catch (e) { return send(ws, { type: 'error', error: e.message }); }
      }
      if (m.type === 'bonusState') return send(ws, { type: 'bonus', bonus: game.bonusState(ws.addr),
                                                    attente: game.enAttente(ws.addr),
                                                    offert: game.coffreOffert(ws.addr) });
      if (m.type === 'claimWelcome') {
        try {
          const reward = game.claimWelcome(ws.addr);
          persistSoon();
          send(ws, { type: 'welcomeClaimed', reward, balance: game.balanceStr(ws.addr), bonus: game.bonusState(ws.addr) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'claimStreak') {
        try {
          const r = game.claimStreak(ws.addr);
          persistSoon();
          send(ws, { type: 'streakClaimed', day: r.day, reward: r.reward, xp: r.xp,
                     balance: game.balanceStr(ws.addr), bonus: game.bonusState(ws.addr),
                     niveau: game.niveau(ws.addr), attente: game.enAttente(ws.addr) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'stake' || m.type === 'unstake' || m.type === 'claimStake') {
        try {
          /* Ferme aux nouvelles mises (cfg.STAKE_OUVERT) : sortir et reclamer restent ouverts. */
          if (m.type === 'stake' && !cfg.STAKE_OUVERT) throw new Error('Staking is closed to new deposits. What you already staked stays yours: claim your rewards or unstake anytime.');
          if (m.type === 'stake') game.stake(ws.addr, m.amount);
          else if (m.type === 'unstake') { const r = game.unstakeAll(ws.addr); send(ws, { type: 'stakeUnstaked', ...r }); }
          else { const r = game.claimStake(ws.addr); send(ws, { type: 'stakeClaimed', reward: r }); }
          persistSoon();
          send(ws, { type: 'stakeInfo', ...game.stakeInfo(ws.addr), balance: game.balanceStr(ws.addr) });
          /* La salle a change de taille pour TOUT LE MONDE. Sans cette ligne,
             les autres joueurs voient une jauge d'il y a une heure et tapent
             un montant qui sera refuse. */
          broadcast({ type: 'stakePool', capacite: game.capaciteStaking() });
          if (m.type === 'stake' && parseFloat(m.amount) >= cfg.NOTIFY_STAKE_MIN) {
            const pct = stakedPct();
            const totalStr = fmtAmt(ethers.utils.formatUnits(game.totalStaked(), cfg.DECIMALS));
            tg.notifyPhoto(cfg.STAKE_IMAGE, `🔒 <b>New stake</b>\n${short(ws.addr)} staked <b>${fmtAmt(m.amount)} $SWOGE</b>` + `\n📊 Total staked: <b>${totalStr} $SWOGE</b>` + (pct ? ` (${pct}% of supply)` : ''));
          }
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'stakeInfo') return send(ws, { type: 'stakeInfo', ...game.stakeInfo(ws.addr), balance: game.balanceStr(ws.addr) });
      if (m.type === 'balance') return send(ws, { type: 'balance', balance: game.balanceStr(ws.addr) });
      /* ---- LE SOLDE DES PARIS, ET SES RETRAITS ----
       * Les jumeaux de `balance`, `withdraw`, `withdrawPending` et
       * `withdrawVoucher`, sur le coffre $SWOGEBET. Meme forme de reponse
       * (`voucher` porte le coffre a appeler), pour que la page n'ait qu'un
       * seul chemin d'encaissement. */
      if (m.type === 'betBalance') return send(ws, { type: 'betBalance', betBalance: game.betBalanceStr(ws.addr) });

      /* ---- LE MIROIR DE SWOGE AI ----
       *
       * Suivre la colonie avec son propre argent. Cinq messages, et tous
       * portent sur LE portefeuille du joueur connecte : `ws.addr` est
       * l'adresse prouvee par signature a la connexion, jamais un champ du
       * message. Un miroir qu'on pourrait designer par son adresse serait un
       * miroir que n'importe qui pourrait vider.
       *
       * La cle privee ne part que sur ces deux messages-la, jamais dans un
       * etat, jamais dans une annonce, jamais dans un journal. */
      /* ---- QUI A LA MAIN SUR LE PAPIER ----
       * AI_OWNER nomme les adresses qui peuvent tenir ou fermer une position
       * de la colonie. L'etat du miroir le dit a la page, qui montre alors les
       * boutons ; le serveur le REVERIFIE a chaque geste. */
      /* ---- SOUMETTRE UN CONTRAT A LA COLONIE (28/09/2026, ai_colonie.soumets) ----
       * Un joueur CONNECTE propose un jeton ; la colonie le lit a son prochain
       * tour et le juge avec ses regles, sans passe-droit. Compte par
       * `ws.addr` (l'adresse prouvee par signature), jamais par un champ du
       * message ; le proprietaire (AI_OWNER) sans limite quotidienne. */
      if (m.type === 'colonieSoumets' || m.type === 'colonieSoumissions') {
        if (!ws.addr) return send(ws, { type: 'error', error: 'connect your wallet to submit a token to the colony' });
        if (m.type === 'colonieSoumets') {
          const r = aiColonie.soumets(String(m.adr || ''), ws.addr, proprietaireIA(ws.addr));
          send(ws, Object.assign({ type: 'colonieSoumis' }, r));
        }
        send(ws, { type: 'colonieSoumissions', liste: aiColonie.soumissions(ws.addr) });
        return;
      }
      if (m.type === 'colonieTiens' || m.type === 'colonieFerme') {
        if (!proprietaireIA(ws.addr)) return send(ws, { type: 'error', error: 'only the colony owner can steer the paper book (AI_OWNER on the server)' });
        try {
          const r = m.type === 'colonieTiens'
            ? aiColonie.tiensParMain(String(m.adr || ''), Number(m.minutes) || 30, 'owner')
            : await aiColonie.fermeParMain(String(m.adr || ''), 'owner');
          send(ws, Object.assign({ type: 'colonieAction', geste: m.type, ok: true }, r));
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'miroirEtat') {
        try { send(ws, await etatMiroirPour(ws)); }
        catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'miroirCree') {
        try {
          const r = await miroir.cree(ws.addr);
          console.log('[miroir] portefeuille cree pour ' + ws.addr.slice(0, 10) + '…');
          send(ws, { type: 'miroirCle', adresse: r.adresse, cle: r.cle, neuf: true });
          send(ws, await etatMiroirPour(ws));
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'miroirCle') {
        try { send(ws, Object.assign({ type: 'miroirCle', neuf: false }, miroir.revele(ws.addr))); }
        catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'miroirPlay') {
        try {
          await miroir.demarre(ws.addr);
          send(ws, await etatMiroirPour(ws));
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'miroirRemetStats') {
        try {
          const r = miroir.remetLesStats(ws.addr);
          send(ws, Object.assign({ type: 'miroirRemetStats' }, r));
          send(ws, await etatMiroirPour(ws));
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'miroirEffaceJournal') {
        try {
          miroir.effaceJournal(ws.addr);
          send(ws, await etatMiroirPour(ws));
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      /* ---- LES DEUX GESTES DU JOUEUR SUR SES POSITIONS ----
       * Vendre maintenant, acheter maintenant. L'adresse du JETON vient du
       * message ; celle du miroir, jamais : c'est celle de la session. */
      if (m.type === 'miroirVends') {
        try {
          const r = await miroir.vendsMaintenant(ws.addr, String(m.adr || ''));
          send(ws, Object.assign({ type: 'miroirVends' }, r));
          /* « Si on ferme un trade avec le miroir, il faut que le papier ferme
             aussi. » Pour le proprietaire seulement : le papier est le livre
             que TOUS les miroirs suivent. Sans position papier (achat a la
             main), il n'y a rien a fermer, et ce n'est pas une erreur. */
          if (proprietaireIA(ws.addr)) {
            try { await aiColonie.fermeParMain(String(m.adr || ''), 'owner'); }
            catch (e) { if (!/no open paper position/.test(e.message)) console.warn('[ai] fermeture papier apres le miroir :', e.message); }
          }
          send(ws, await etatMiroirPour(ws));
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'miroirOuvre') {
        try {
          const r = await miroir.ouvreMaintenant(ws.addr, String(m.adr || ''));
          send(ws, Object.assign({ type: 'miroirOuvre' }, r));
          send(ws, await etatMiroirPour(ws));
        } catch (e) {
          send(ws, { type: 'error', error: e.message });
          /* Le journal dit pourquoi rien n'est parti : on le renvoie. */
          try { send(ws, await etatMiroirPour(ws)); } catch (e2) {}
        }
        return;
      }
      if (m.type === 'miroirStop') {
        try {
          /* La destination n'est pas choisie par le message : c'est le
             portefeuille du COMPTE, celui qui a signe la connexion. Laisser le
             client nommer l'adresse de sortie, c'est offrir le balayage a qui
             sait envoyer un message. */
          const r = await miroir.arrete(ws.addr, ws.addr);
          send(ws, Object.assign({ type: 'miroirStop' }, r));
          send(ws, await etatMiroirPour(ws));
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }

      /* ---- ÉTAGE 2 PANCAKESWAP : les VRAIS BNB, réservé au propriétaire ----
       * C'est le bot d'argent réel du propriétaire (AI_OWNER) : chaque geste le
       * REVÉRIFIE ici, la page ne fait que montrer les boutons. La clé privée ne
       * part que sur cree/cle, jamais dans un état. La destination du stop est le
       * portefeuille du COMPTE (ws.addr), jamais une adresse reçue. */
      if (m.type === 'pancakeReelEtat' || m.type === 'pancakeReelCree' || m.type === 'pancakeReelCle'
          || m.type === 'pancakeReelPlay' || m.type === 'pancakeReelStop') {
        if (!proprietaireIA(ws.addr)) return send(ws, { type: 'error', error: 'only the colony owner can run the real PancakeSwap wallet (AI_OWNER on the server)' });
        try {
          if (m.type === 'pancakeReelEtat') { send(ws, etatPancakeReelPour(ws)); return; }
          if (m.type === 'pancakeReelCree') {
            const r = await predictPancakeReel.cree(ws.addr);
            console.log('[pancake] etage 2 : portefeuille cree pour ' + ws.addr.slice(0, 10) + '…');
            send(ws, { type: 'pancakeReelCle', adresse: r.adresse, cle: r.cle, neuf: true });
            send(ws, etatPancakeReelPour(ws));
            return;
          }
          if (m.type === 'pancakeReelCle') { send(ws, Object.assign({ type: 'pancakeReelCle', neuf: false }, predictPancakeReel.revele(ws.addr))); return; }
          if (m.type === 'pancakeReelPlay') {
            const r = await predictPancakeReel.demarre(ws.addr);
            send(ws, Object.assign({ type: 'pancakeReelPlay' }, r));
            send(ws, etatPancakeReelPour(ws));
            return;
          }
          if (m.type === 'pancakeReelStop') {
            /* Destination = le portefeuille du COMPTE, jamais une adresse du message. */
            const r = await predictPancakeReel.arrete(ws.addr, ws.addr);
            send(ws, Object.assign({ type: 'pancakeReelStop' }, r));
            send(ws, etatPancakeReelPour(ws));
            return;
          }
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'betWithdraw') {
        try {
          if (!chainBet.suitLesRetraits()) throw new Error('the $SWOGEBET vault is not deployed yet');
          try { game.noteBetRetireOnChain(ws.addr, await chainBet.withdrawnOnChain(ws.addr)); }
          catch (e) { /* la chaine est muette : on garde ce qu'on croyait */ }
          const cumulative = game.requestBetWithdraw(ws.addr, m.amount);
          persistSoon();
          const voucher = await chainBet.signVoucher(ws.addr, cumulative);
          send(ws, { type: 'voucher', voucher, vault: cfg.BET_VAULT_ADDRESS, coffre: 'bet',
                     betBalance: game.betBalanceStr(ws.addr) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'betWithdrawPending') {
        if (chainBet.suitLesRetraits()) {
          try { game.noteBetRetireOnChain(ws.addr, await chainBet.withdrawnOnChain(ws.addr)); }
          catch (e) { /* muette : on repond avec ce qu'on croyait */ }
        }
        const b = game.bonBetEnAttente(ws.addr);
        return send(ws, { type: 'bonAttente', coffre: 'bet',
                          montant: ethers.utils.formatUnits(b.du, cfg.DECIMALS) });
      }
      if (m.type === 'betWithdrawVoucher') {
        try {
          if (!chainBet.suitLesRetraits()) throw new Error('the $SWOGEBET vault is not deployed yet');
          try { game.noteBetRetireOnChain(ws.addr, await chainBet.withdrawnOnChain(ws.addr)); }
          catch (e) { /* muette : on repond avec ce qu'on croyait */ }
          const b = game.bonBetEnAttente(ws.addr);
          if (b.cumulative.lte(0)) throw new Error('you have no withdrawal to claim');
          if (b.du.lte(0)) throw new Error('your last withdrawal has already been claimed on-chain');
          const voucher = await chainBet.signVoucher(ws.addr, b.cumulative);
          send(ws, { type: 'voucher', voucher, vault: cfg.BET_VAULT_ADDRESS, coffre: 'bet',
                     enAttente: ethers.utils.formatUnits(b.du, cfg.DECIMALS),
                     betBalance: game.betBalanceStr(ws.addr) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      /* L'historique du joueur. On rend une PAGE, pas tout : un joueur de la
         premiere heure a des dizaines de milliers de manches, et les lui
         envoyer d'un bloc bloquerait sa page comme le serveur. Le curseur est
         un horodatage — « ce qui precede cet instant » — plutot qu'un numero
         de page : rien ne se decale si une manche se termine entre deux
         demandes. */
      /* ---- profil : nom, visage, amis, virement ---- */
      if (m.type === 'setProfile') {
        try {
          const out = { type: 'profile' };
          if (m.name !== undefined) out.name = game.setPublicName(ws.addr, m.name);
          if (m.avatar !== undefined) out.avatar = game.setVisage(ws.addr, m.avatar);
          /* Un nom se PAIE, et le paiement doit etre ecrit tout de suite : un
             redemarrage entre le debit et la sauvegarde periodique ferait
             repayer le joueur. Meme raison que pour un depot. */
          if (m.name !== undefined) persist(); else persistSoon();
          out.profile = game.profilPublic(ws.addr);
          out.avatars = require('./game').Game.VISAGES;
          out.prixNom = game.prixNom(ws.addr);
          out.balance = game.balanceStr(ws.addr);
          send(ws, out);
          /* Le nom s'affiche chez les AUTRES : les tables partagees doivent le
             reprendre tout de suite, sinon un joueur se renomme et reste
             affiche sous l'ancien nom jusqu'a la manche suivante. */
          broadcast({ type: 'profilePublic', profile: game.profilPublic(ws.addr) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'profile') {
        return send(ws, { type: 'profile', profile: game.profilPublic(ws.addr), prixNom: game.prixNom(ws.addr),
                          avatars: require('./game').Game.VISAGES,
                          friends: game.amis(ws.addr),
                          pending: game.amisEnAttente(ws.addr),
                          unread: game.transfertsNonLus(ws.addr),
                          niveau: game.niveau(ws.addr),
                          stats: game.stats(ws.addr) });
      }
      /* Le parrainage. Le lien s'attache une fois pour la vie ; le reste
         n'est que de la lecture et un encaissement. */
      if (m.type === 'referral') {
        if (m.bind) {
          try {
            const r = game.lieParrain(ws.addr, m.bind);
            persistSoon();
            /* Le parrain doit VOIR arriver son filleul : c'est la seule
               recompense immediate d'un lien partage, le reste vient plus
               tard et par petits bouts. */
            toAddr(r.parrain, { type: 'referral', ...game.parrainage(r.parrain),
                                nouveau: game._p(ws.addr).name });
          } catch (e) { return send(ws, { type: 'referral', ...game.parrainage(ws.addr), error: e.message }); }
        }
        return send(ws, { type: 'referral', ...game.parrainage(ws.addr) });
      }
      /* LA BOUTIQUE. Deux messages : lire, et ouvrir un coffre.
         `shop` sans rien est une lecture pure — le catalogue et l'inventaire.
         `shopOpen` debite et tire. On repond TOUJOURS par un `shop` complet
         apres l'ouverture, pour que la page n'ait pas a recoller l'inventaire
         elle-meme : elle recoit l'objet gagne ET l'etat qui en decoule. */
      /* ---- LE COFFRE DU JOUR ----
       *
       * Deux messages et pas un : demander l'etat ne doit jamais ouvrir. Un
       * seul message qui ferait les deux ouvrirait le coffre a la premiere
       * connexion du jour, sans que le joueur ait rien touche — et l'ouverture
       * d'un coffre est precisement ce qu'on veut qu'il vienne faire. */
      if (m.type === 'freeChest') {
        return send(ws, { type: 'freeChest', ...game.coffreOffert(ws.addr),
                          attente: game.enAttente(ws.addr) });
      }
      if (m.type === 'freeChestOpen') {
        let gagne;
        try {
          gagne = game.ouvreCoffreOffert(ws.addr);
        } catch (e) { return send(ws, { type: 'freeChest', ...game.coffreOffert(ws.addr),
                                        attente: game.enAttente(ws.addr), error: e.message }); }
        persistSoon();
        notifyCoffre(ws.addr, gagne);
        return send(ws, { type: 'shop', ...game.boutiqueEtat(ws.addr, gagne.saison),
                          balance: gagne.balance, gagne,
                          offert: game.coffreOffert(ws.addr), attente: game.enAttente(ws.addr) });
      }
      if (m.type === 'pending') {
        return send(ws, { type: 'pending', attente: game.enAttente(ws.addr),
                          offert: game.coffreOffert(ws.addr) });
      }
      if (m.type === 'shop') {
        /* L'etat du coffre offert part AVEC la boutique : la carte est en tete
           du panneau, et la demander a part ferait apparaitre le reste avant
           elle — un panneau qui se remplit par morceaux dans le desordre. */
        return send(ws, { type: 'shop', ...game.boutiqueEtat(ws.addr, m.season),
                          balance: game.balanceStr(ws.addr),
                          offert: game.coffreOffert(ws.addr), attente: game.enAttente(ws.addr) });
      }
      if (m.type === 'shopOpen') {
        let gagne;
        try {
          gagne = game.boutiqueAchat(ws.addr, m.chest);
        } catch (e) { return send(ws, { type: 'shop', ...game.boutiqueEtat(ws.addr, m.season),
                                        balance: game.balanceStr(ws.addr), error: e.message }); }
        persistSoon();
        notifyCoffre(ws.addr, gagne);
        /* L'etat rendu est celui de la saison du COFFRE, pas de la saison
           demandee : on vient d'ouvrir une caisse d'armes, la planche qui
           s'affiche derriere doit etre celle des armes. */
        return send(ws, { type: 'shop', ...game.boutiqueEtat(ws.addr, gagne.saison),
                          balance: gagne.balance, gagne });
      }
      /* ---- LES SKINS ----
       *
       * Rien a voir avec les saisons : pas de tirage, pas de coffre, pas de
       * `season` dans le message. Un catalogue fixe, disponible en
       * permanence, et un achat direct. */
      if (m.type === 'skins') {
        return send(ws, { type: 'skins', ...game.skinsEtat(ws.addr) });
      }
      if (m.type === 'skinBuy') {
        let r = null, err = null;
        try { r = game.acheteSkin(ws.addr, m.id); }
        catch (e) { err = e.message; }
        if (!err) { persistSoon(); notifySkinBuy(ws.addr, r); }
        return send(ws, { type: 'skins', ...game.skinsEtat(ws.addr),
                          balance: game.balanceStr(ws.addr), error: err || undefined,
                          achete: err ? undefined : r.id });
      }
      if (m.type === 'skinChoisi') {
        try { game.choisitSkin(ws.addr, m.id); }
        catch (e) { return send(ws, { type: 'skins', ...game.skinsEtat(ws.addr), error: e.message }); }
        persistSoon();
        return send(ws, { type: 'skins', ...game.skinsEtat(ws.addr) });
      }
      /* ---- LE PERSONNAGE ----
       *
       * Un skin, sa progression et son equipement. `m.skin` designe LEQUEL —
       * un joueur en possede jusqu'a six, chacun avec sa propre fiche. */
      /* ---- ET ON SE RHABILLE SANS SORTIR ----
       * S'equiper en plein combat ne changeait rien pour le serveur : il
       * continuait de tirer avec l'arme d'avant, pendant que la page dessinait
       * celle d'apres. On voyait les deux. */

      if (m.type === 'personnage') {
        const r = game.personnageEtat(ws.addr, m.skin);
        return send(ws, { type: 'personnage', skin: m.skin, etat: r });
      }
      /* Les quatre emplacements d'equipement partagent une seule route : le
         type de message dit lequel, `ROUTES_EQUIPE` dit quelle methode
         appeler. Un cinquieme emplacement (une armure de dos, disons)
         n'ajoutera qu'une ligne ici, jamais un nouveau bloc if. */
      const ROUTES_EQUIPE = {
        equipeFruit: (a, s, i) => game.equipeFruit(a, s, i),
        equipeArme: (a, s, i) => game.equipeArme(a, s, i),
        equipeArmure: (a, s, i) => game.equipeArmure(a, s, i),
        equipeBague: (a, s, i) => game.equipeBague(a, s, i),
      };
      /* ---- S'EQUIPER DEPUIS LE SAC, EN UN GESTE ----
       * Un double-clic sur une piece du sac la porte et rend l'ancienne AU
       * SAC. La page le faisait en deux messages — ranger au coffre, puis
       * equiper — et l'ancienne restait alors au coffre, que le joueur ne
       * voit pas depuis le monde. Il la croyait perdue.
       * Les trois etats qui changent repartent ensemble : la fiche (ce qu'on
       * porte), le coffre et le sac. Trois reponses separees se seraient
       * croisees, et la page aurait montre un instant un sac sans la piece et
       * un personnage sans arme. */
      /* ---- RANGER SON SAC ----
       * Huit places, et le droit de les ranger. Le sac se lit d'un coup d'oeil
       * en combat : « ma potion est toujours en bas a droite » vaut une
       * demi-seconde a chaque fois qu'on la cherche. */
      /* ---- LES FIOLES DE STAT : RANGER, RESSORTIR, BOIRE ----
       * Trois gestes sur la meme reserve. Le coffre garde, le sac risque, et
       * boire est enfin un geste qu'on choisit au lieu d'un pas de cote. */
      /* `fioleRangeTout` passe par la MEME reponse que les trois autres : elle
         renvoie deja la reserve entiere et le sac, c'est-a-dire tout ce que la
         page doit reafficher. Un message a part aurait demande de tenir deux
         formes de reponse d'accord pour un seul panneau. */
      if (m.type === 'fioleRange' || m.type === 'fioleSort' || m.type === 'fioleBoit'
          || m.type === 'fioleRangeTout') {
        if (!ws.addr) return;
        let r = null, err = null;
        try {
          if (m.type === 'fioleRange') r = game.rangeFiole(ws.addr, m.stat);
          else if (m.type === 'fioleRangeTout') r = game.rangeToutesLesFioles(ws.addr);
          else if (m.type === 'fioleSort') r = game.sortFiole(ws.addr, m.stat);
          else r = game.boitFiole(ws.addr, m.skin || ws.realmSkin || game._p(ws.addr).skinActif, m.stat);
        } catch (e) { err = e.message; }
        if (!err) persistSoon();
        const skin = m.skin || ws.realmSkin || game._p(ws.addr).skinActif;
        return send(ws, { type: m.type, ...(r || {}), error: err || undefined,
                          fioles: game.fiolesPour(ws.addr),
                          sacJoueur: game.sacPour(ws.addr),
                          /* La fiche repart quand on a BU : la stat vient de
                             changer, et le panneau doit le montrer sans qu'on
                             la lui recalcule. */
                          ...(m.type === 'fioleBoit' && !err && skin
                              ? { etat: game.personnageEtat(ws.addr, skin), skin } : {}) });
      }
      /* ---- OUVRIR UN OEUF ----
       * Un seul geste, et il est definitif : l'oeuf disparait, le familier
       * arrive. Le client ne nomme QUE l'espece — il ne dit ni combien, ni
       * lequel des deux qu'il porte, parce qu'un oeuf de feu vaut un oeuf de
       * feu et qu'il n'y a rien a choisir.
       * La liste complete des familiers repart avec la reponse : le panneau
       * doit montrer le nouveau venu sans un aller-retour de plus. */
      if (m.type === 'oeufOuvre') {
        if (!ws.addr) return;
        let r = null, err = null;
        try { r = game.ouvreOeuf(ws.addr, m.espece); }
        catch (e) { err = e.message; }
        if (!err) persistSoon();
        return send(ws, { type: 'oeufOuvre', ...(r || {}), error: err || undefined,
                          sacJoueur: game.sacPour(ws.addr),
                          /* Les oeufs, les DEUX moities ensemble. Le coffre a
                             oeufs de la salle montre le sac et le coffre cote
                             a cote, et deux listes envoyees a deux moments
                             differents s'afficheraient dans deux etats
                             differents — c'est exactement ce qui s'etait
                             passe : le coffre partait a chaque message, le sac
                             presque jamais. */
                          oeufs: game.oeufsDuJoueur(ws.addr),
                          coffreOeufs: game.oeufsDuCoffre(ws.addr),
                          familiers: game.familiersDe(ws.addr) });
      }
      /* Les familiers d'un compte, sur demande. Le panneau de Petworld les
         lit a l'ouverture ; les envoyer avec `auth` les enverrait a tous ceux
         qui n'y mettront jamais les pieds. */
      /* ---- LES OEUFS RANGES AU COFFRE ----
       * Ils voyagent avec la liste des familiers : le panneau montre les deux
       * ensemble (« tu as celui-la, donc cet oeuf-la ne peut plus eclore »),
       * et deux messages pour une seule question auraient laisse la page les
       * afficher dans deux etats differents pendant une demi-seconde. */
      if (m.type === 'oeufRange' || m.type === 'oeufSort') {
        if (!ws.addr) return;
        let r = null, err = null;
        try {
          r = m.type === 'oeufRange' ? game.rangeOeuf(ws.addr, m.espece)
                                     : game.sortOeuf(ws.addr, m.espece);
        } catch (e) { err = e.message; }
        if (!err) persistSoon();
        return send(ws, { type: m.type, ...(r || {}), error: err || undefined,
                          sacJoueur: game.sacPour(ws.addr),
                          oeufs: game.oeufsDuJoueur(ws.addr),
                          coffreOeufs: game.oeufsDuCoffre(ws.addr) });
      }
      if (m.type === 'familiers') {
        if (!ws.addr) return;
        return send(ws, { type: 'familiers', familiers: game.familiersDe(ws.addr),
                          coffreOeufs: game.oeufsDuCoffre(ws.addr),
                          oeufs: game.oeufsDuJoueur(ws.addr),
                          /* ---- ET LE SAC AVEC ----
                           * Le rayon des animaux montre desormais les oeufs
                           * qui sont ENCORE dans le sac, avec le bouton qui
                           * les range. Sans le sac dans cette reponse, la page
                           * les dessinait depuis un etat vieux de plusieurs
                           * messages : un oeuf ramasse a l'instant n'y
                           * figurait pas, et le joueur ne trouvait rien a
                           * ranger. Le coffre et le sac sont les deux moities
                           * d'une meme question — on les envoie ensemble,
                           * comme `oeufRange` le fait deja. */
                          sacJoueur: game.sacPour(ws.addr),
                          /* Les regles du repas partent d'ici. Une page qui
                             ecrirait « Common and Rare only » de son cote
                             continuerait de le promettre le jour ou l'on
                             ouvre l'epique. */
                          reglesFam: Game.reglesFamilier(),
                          or: Math.floor(game.orDe(ws.addr)) });
      }
      /* ---- ON LE NOURRIT ----
       * Une piece du sac contre de l'XP et de l'or. On renvoie le SAC et l'OR
       * avec la reponse : le panneau montre les trois au meme endroit, et les
       * laisser se rafraichir chacun de leur cote aurait affiche un sac vide
       * a cote d'un or inchange pendant une demi-seconde. */
      if (m.type === 'familierNourrit') {
        if (!ws.addr) return;
        let r = null, err = null;
        try { r = game.nourritFamilier(ws.addr, m.espece, m.item); }
        catch (e) { err = e.message; }
        if (!err) persistSoon();
        return send(ws, { type: 'familierNourrit', ...(r || {}), error: err || undefined,
                          familiers: game.familiersDe(ws.addr),
                          sacJoueur: game.sacPour(ws.addr),
                          or: Math.floor(game.orDe(ws.addr)) });
      }
      /* ---- CHOISIR CELUI QUI SORT ----
       * `rhabille` fait suivre au monde de combat, comme pour un changement
       * d'arme : sans lui, le nouveau compagnon n'apparaitrait qu'a la
       * prochaine entree et le choix se lirait comme n'ayant pas pris. */
      if (m.type === 'familierSort') {
        if (!ws.addr) return;
        let r = null, err = null;
        try { r = game.sortFamilier(ws.addr, m.espece === null ? null : m.espece); }
        catch (e) { err = e.message; }
        if (!err) { persistSoon(); rhabille(ws.addr); }
        return send(ws, { type: 'familierSort', ...(r || {}), error: err || undefined,
                          familiers: game.familiersDe(ws.addr) });
      }
      if (m.type === 'sacDeplace') {
        if (!ws.addr) return;
        let err = null;
        try { game.deplaceSac(ws.addr, m.de, m.vers); }
        catch (e) { err = e.message; }
        if (!err) persistSoon();
        return send(ws, { type: 'sacDeplace', error: err || undefined,
                          sacJoueur: game.sacPour(ws.addr) });
      }
      if (m.type === 'equipeDuSac') {
        if (!ws.addr) return;
        let r = null, err = null;
        try { r = game.equipeDuSac(ws.addr, m.skin, m.item); }
        catch (e) { err = e.message; }
        if (!err) { persistSoon(); rhabille(ws.addr); }
        return send(ws, { type: 'equipeDuSac', ...(r || {}), error: err || undefined,
                          skin: m.skin,
                          etat: err ? null : game.personnageEtat(ws.addr, m.skin),
                          equipable: err ? null : game.equipablesPour(ws.addr),
                          sacJoueur: game.sacPour(ws.addr) });
      }
      if (ROUTES_EQUIPE[m.type]) {
        let r = null, err = null;
        try { r = ROUTES_EQUIPE[m.type](ws.addr, m.skin, m.item); }
        catch (e) { err = e.message; }
        if (!err) { persistSoon(); rhabille(ws.addr); }
        return send(ws, { type: 'personnage', skin: m.skin, etat: r,
                          error: err || undefined });
      }
      /* La liste de ce qu'il y a a equiper — fruits, armes, armures et
         bagues possedes, quelle que soit la saison ouverte dans la boutique
         en ce moment. */
      if (m.type === 'equipable') {
        return send(ws, { type: 'equipable', ...game.equipablesPour(ws.addr) });
      }
      /* ==================== CE QUE LE JOUEUR DIT ====================
       *
       * Le contrat tient en deux lignes : la page envoie `{type:'dit',texte}`,
       * le serveur rediffuse `{type:'dit',id,texte}` — `id` etant l'adresse,
       * exactement l'identifiant sous lequel ce joueur apparait deja dans les
       * instantanes de position. Le meme identifiant que ses deplacements,
       * parce que la page doit poser la bulle sur un corps qu'elle dessine
       * deja : un identifiant a elle aurait oblige a tenir une table de
       * correspondance, et une table de correspondance se desynchronise.
       *
       * TOUT SE DECIDE DANS `game.dit` : le nettoyage et le debit. Ici on ne
       * fait que porter. Un refus ne repond RIEN — ni erreur, ni fermeture :
       * repondre a chaque message de trop ferait du flood un moyen de faire
       * emettre le serveur, ce qui est exactement ce qu'on lui refuse.
       *
       * Le public est celui de ses DEPLACEMENTS, `versLePublicDe` : dans un
       * donjon, ce donjon ; dans un monde ouvert ou dans le hall, ceux qui le
       * voient bouger. Il se recoit lui-meme — sans quoi il croirait que rien
       * n'est parti et recommencerait, ce que la limite de debit punirait.
       */
      if (m.type === 'dit') {
        if (!ws.addr) return;
        const texte = game.dit(ws.addr, m.texte, Date.now());
        if (!texte) return;
        return versLePublicDe(ws, { type: 'dit', id: ws.addr, texte });
      }
      /* ---- LE NEXUS : QUI EST LA, ET OU ----
       *
       * Le skin n'est JAMAIS pris a la parole du client : il vient de
       * `skinActif`, la meme valeur que rend `skins`. Un joueur ne peut donc
       * pas se faire passer pour un autre personnage aux yeux des autres —
       * il n'y a tout simplement pas de champ ou l'ecrire. */
      /* ================== LES CARTES DES JOUEURS ==================
       *
       * Quatre routes, et une seule idee : `ws.addr` DECIDE. C'est l'adresse
       * authentifiee de la socket, pas une adresse que le message porterait —
       * un message peut dire ce qu'il veut, une socket a du passer par la
       * porte. Toute la regle « personne d'autre ne peut modifier » tient a
       * cette distinction, et elle est deja faite dans `game.js` : ici on ne
       * fait que lui donner la bonne adresse.
       *
       * Elles REPONDENT toujours, meme pour refuser, et le refus porte sa
       * raison. Une route muette laisse la page deviner : elle affiche « ... »
       * pour toujours, ou pire, elle croit que c'est enregistre.
       */
      /* ---- ON NE COMPACTE QUE POUR QUI L'A DEMANDE ----
       *
       * `pal: 1` dans la demande veut dire « je sais lire une palette ». Une
       * page qui n'a pas recharge ne le dit pas, et recoit les noms comme
       * avant : sans ce drapeau, le jour du deploiement, toutes les pages
       * encore ouvertes auraient affiche des cartes vides — un sol fait
       * d'indices qu'elles ne savent pas traduire.
       * C'est le meme raisonnement que pour la LECTURE des cartes anciennes,
       * dans l'autre sens : un format nouveau ne se met jamais en travers de
       * celui qui n'a rien demande. */
      const compacteSiVoulu = (q, carte) => (q && q.pal === 1
        ? Game.carteCompacte(carte) : carte);

      if (m.type === 'carteListe') {
        if (!ws.addr) return;
        return send(ws, { type: 'cartes', liste: game.vitrineCartes(ws.addr) });
      }
      /* ---- PARTIR D'UN MONDE QUI EXISTE ----
       *
       * Demande : « qu'on voie les mondes deja existants, et qu'en faisant un
       * nouveau projet on puisse choisir une carte qui existe ». Le serveur en
       * rend une COPIE au format de l'editeur — un cote, des cases de sol, des
       * objets poses. Rien de ce qui sort d'ici ne revient dans le jeu tout
       * seul : c'est un point de depart, pas un lien.
       *
       * La route ne SIGNE rien, ne DEBITE rien et ne garde rien. Elle est
       * ouverte a tout joueur identifie, comme la galerie : proposer une
       * amelioration suppose de pouvoir regarder ce qu'on ameliore.
       *
       * `modeleDeMonde` rend `null` pour tout ce qui n'a pas de plan fixe — les
       * donjons se retirent au sort a chaque ouverture, il n'y a donc rien a
       * copier. On repond alors par un refus NOMME plutot que par une carte
       * vide : une grille blanche laisserait croire que le monde est vide. */
      /* ---- ET LE NEXUS, C'EST CELUI QUI TOURNE ----
       * Le monde ouvert tire ses salles et ses rochers au demarrage, comme un
       * donjon — mais contrairement a un donjon, il ne se retire pas a chaque
       * visite : c'est UN endroit, celui ou tout le monde se trouve. On copie
       * donc la simulation VIVANTE, et pas un tirage neuf. « Un Nexus » et
       * « le Nexus » sont deux choses differentes, et la seconde est celle
       * qu'on veut pouvoir proposer de changer. */
      if (m.type === 'carteModele') {
        if (!ws.addr) return;
        const modele = monde.modeleDeMonde(String(m.monde || ''),
                                           { salles: realm.salles, obstacles: realm.obstacles });
        if (!modele) {
          return send(ws, { type: 'carteModele', error: 'this place has no fixed map to copy',
                            code: 'sansPlan' });
        }
        return send(ws, { type: 'carteModele', carte: compacteSiVoulu(m, modele) });
      }
      /* LIRE EST OUVERT A TOUS : c'est tout l'interet d'une galerie. On envoie
         donc la carte entiere, avec `mienne` pour que la page sache si elle
         doit proposer d'editer — sans que ce drapeau ne garde quoi que ce
         soit, puisque le refus vit dans `enregistreCarte`. */
      if (m.type === 'carteLit') {
        if (!ws.addr) return;
        const k = game.carte(m.id);
        if (!k) return send(ws, { type: 'carte', error: 'carte inconnue', code: 'inconnue' });
        return send(ws, { type: 'carte', carte: compacteSiVoulu(m, {
          id: k.id, nom: k.nom, cote: k.cote, mode: k.mode || 'plat', cases: k.cases,
          objets: k.objets || [], depart: k.depart || null,
          modifie: k.modifie, mienne: k.addr === ws.addr,
          auteur: (game.players.get(k.addr) && game.players.get(k.addr).name) || null,
        }) });
      }
      if (m.type === 'carteEnregistre') {
        if (!ws.addr) return;
        const r = game.enregistreCarte(ws.addr, m.id, m.carte);
        if (typeof r === 'string') {
          return send(ws, { type: 'carte', error: r, code: Game.codeDuRefus(r) });
        }
        persistSoon();
        /* On rend l'IDENTITE et non le contenu : la page a deja le dessin, elle
           vient de l'envoyer. Le seul chose qu'elle ne connaisse pas est le
           numero d'une carte qui vient de naitre — sans lui, le second
           enregistrement en creerait une deuxieme. */
        return send(ws, { type: 'carte', enregistre: { id: r.id, nom: r.nom, modifie: r.modifie },
                          liste: game.vitrineCartes(ws.addr) });
      }
      if (m.type === 'carteSupprime') {
        if (!ws.addr) return;
        const r = game.supprimeCarte(ws.addr, m.id);
        if (typeof r === 'string') {
          return send(ws, { type: 'carte', error: r, code: Game.codeDuRefus(r) });
        }
        persistSoon();
        return send(ws, { type: 'carte', supprime: r.id, liste: game.vitrineCartes(ws.addr) });
      }
      if (m.type === 'nexusJoin') {
        if (!ws.addr) return;
        ws.nexusEtat = { x: 1280, y: 1228, dir: 'down', anim: 'idle' };
        nexusClients.add(ws);
        return;
      }
      if (m.type === 'nexusMove') {
        if (!ws.addr || !nexusClients.has(ws)) return;
        const x = Number(m.x), y = Number(m.y);
        ws.nexusEtat = {
          x: Number.isFinite(x) ? Math.max(-2000, Math.min(6000, x)) : 0,
          y: Number.isFinite(y) ? Math.max(-2000, Math.min(6000, y)) : 0,
          dir: NEXUS_DIRS.has(m.dir) ? m.dir : 'down',
          anim: NEXUS_ANIMS.has(m.anim) ? m.anim : 'idle',
        };
        return;
      }
      /* ---- JETER UNE PIECE DANS LE HALL ----
       *
       * Meme geste que dans le monde de combat, meme sac, meme minute, et le
       * MEME code de sol (voir sacs.js). Ce qui change est l'endroit ou vit le
       * sol — et donc qui verifie quoi.
       *
       * Le client nomme UNE case de son sac. Il ne dit ni ou poser le sac, ni
       * lequel : la position vient de `ws.nexusEtat`, que le serveur tient
       * lui-meme. Le laisser envoyer un point aurait permis de poser un sac a
       * l'autre bout du hall — ou sur quelqu'un d'autre.
       */
      if (m.type === 'nexusDepose') {
        if (!ws.addr || !nexusClients.has(ws)) return;
        const ou = ouDansLeNexus(ws);
        if (!ou) return;
        const fiole = /^st:/.test(String(m.item)) ? String(m.item).slice(3) : null;
        /* Et l'oeuf, troisieme forme de clef : « oe:<espece> ». Comme la
           fiole, il n'a pas d'identifiant de catalogue — il ne s'achete pas et
           ne se vend pas. */
        const oeuf = /^oe:/.test(String(m.item)) ? String(m.item).slice(3) : null;
        let sorti = null;
        /* On SORT d'abord de l'inventaire, et seulement ensuite on pose. Un sac
           cree avant le retrait laisserait, si le retrait echoue, la piece au
           sol ET dans le sac : la seule facon de la dupliquer. */
        try {
          sorti = oeuf ? game.poseOeufAuSol(ws.addr, oeuf)
                : fiole ? game.poseFioleAuSol(ws.addr, fiole)
                        : game.poseAuSol(ws.addr, m.item);
        } catch (e) { return send(ws, { type: 'nexusDepose', refus: e.message }); }
        const r = sacs.depose(nexusSacs, ou.x, ou.y, ws.addr, sorti,
                              () => nexusSacNo++);
        if (!r || r.refuse) {
          /* Le sol n'en a pas voulu — huit places prises. On REMET la piece :
             sans ce retour, un sac plein la ferait disparaitre, et elle aurait
             ete prise au joueur avant qu'on sache s'il y avait la place. */
          try {
            if (oeuf) game.prendOeuf(ws.addr, oeuf);
            else if (fiole) game.prendFiole(ws.addr, fiole);
            else game.prendDuSol(ws.addr, m.item);
          } catch (e) {}
          return send(ws, { type: 'nexusDepose', refus: (r && r.raison) || 'refuse' });
        }
        persistSoon();
        return send(ws, { type: 'nexusDepose', ...sorti, id: r.id, sac: r.sac,
                          sacJoueur: game.sacPour(ws.addr) });
      }
      /* ---- ET LE RAMASSER ----
       *
       * Le client nomme le sac et la place. Le serveur verifie qu'il est
       * DESSUS, avec la position qu'il a lui-meme enregistree : nommer un
       * identifiant suffirait sinon a vider un sac a l'autre bout du hall, et
       * les sacs sont exactement ce qu'on aurait interet a voler.
       */
      if (m.type === 'nexusRamasse') {
        if (!ws.addr || !nexusClients.has(ws)) return;
        const ou = ouDansLeNexus(ws);
        if (!ou) return;
        const s0 = sacs.sousLesPieds(nexusSacs, ou.x, ou.y);
        if (!s0) return send(ws, { type: 'nexusRamasse', refus: 'trop-loin' });
        /* Si le client a nomme un sac, ce doit etre CELUI-LA : un sac expire
           pendant que le doigt descendait ne doit pas faire prendre son
           voisin. */
        if (m.i !== undefined && m.i !== null && Number(m.i) !== s0.id) {
          return send(ws, { type: 'nexusRamasse', refus: 'trop-loin' });
        }
        const r = sacs.prend(nexusSacs, s0, m.place, (o) => {
          /* ON DEMANDE AVANT DE PRENDRE : un sac plein doit laisser la piece
             dans le sac au sol, pas la detruire en la refusant. */
          try {
            if (o.oeuf) game.prendOeuf(ws.addr, o.oeuf);
            else if (o.stat) game.prendFiole(ws.addr, o.stat);
            else if (o.item) game.prendDuSol(ws.addr, o.item);
            else return 'inconnu';
            return true;
          } catch (e) { return e.message; }
        });
        if (!r) return send(ws, { type: 'nexusRamasse', refus: 'rien-la' });
        if (r.refuse) return send(ws, { type: 'nexusRamasse', refus: r.raison });
        persistSoon();
        return send(ws, { type: 'nexusRamasse', ...r,
                          sacJoueur: game.sacPour(ws.addr) });
      }
      /* ---- LE MONDE DE COMBAT ----
       *
       * Trois messages, et pas un de plus : entrer, dire ou l'on est, tirer.
       * Le client ne dit JAMAIS qu'il a touche, tue, ou perdu de la vie —
       * c'est le serveur qui constate. Des objets payes en vrai $SWOGE
       * disparaissent a la mort ; laisser le navigateur annoncer un resultat
       * reviendrait a lui laisser decider s'il les garde.
       */
      /* ---- RANGER AU COFFRE, ET REPRENDRE ----
       * Le seul geste qui change le RISQUE d'un objet : le sac part avec le
       * personnage s'il meurt, le coffre survit. On renvoie l'inventaire
       * complet pour que le panneau n'ait rien a deviner. */
      /* ---- LES POTIONS ----
       * Achat a prix fixe, et consommation. Boire SOIGNE dans le monde :
       * c'est la seule chose que ce message change, et c'est le serveur qui
       * la pose sur le joueur en jeu — le client ne fait que demander. */
      if (m.type === 'potionAchat') {
        if (!ws.addr) return;
        let err = null, r = null;
        try { r = game.achetePotion(ws.addr, m.cle, m.qte); persistSoon(); }
        catch (e) { err = e.message; }
        /* L'achat a vide une partie de la file : la page doit le voir tout de
           suite, sinon elle propose encore un stock qu'on vient de prendre. */
        send(ws, { type: 'potionMarche', ...game.potionsMarche(ws.addr),
                   potions: game.potionsPour(ws.addr),
                   fioles: game.fiolesPour(ws.addr),
                   balance: game.balanceStr(ws.addr) });
        return send(ws, { type: 'equipable', ...game.equipablesPour(ws.addr),
                          balance: game.balanceStr(ws.addr),
                          achat: r || undefined, error: err || undefined });
      }
      /* ---- L'ETAL DES POTIONS : METTRE EN VENTE, REPRENDRE, ACHETER ----
       *
       * Les trois repondent la MEME chose — l'etat complet du marche plus
       * l'inventaire — parce que les trois le changent. Renvoyer un accuse de
       * reception aurait oblige la page a deviner le nouvel etat, et une page
       * qui devine finit par afficher un stock qui n'existe plus. */
      if (m.type === 'potionMarche') {
        if (!ws.addr) return;
        return send(ws, { type: 'potionMarche', ...game.potionsMarche(ws.addr),
                          potions: game.potionsPour(ws.addr),
                          fioles: game.fiolesPour(ws.addr),
                          balance: game.balanceStr(ws.addr) });
      }
      if (m.type === 'potionVend' || m.type === 'potionReprend') {
        if (!ws.addr) return;
        let err = null, r = null;
        try {
          r = m.type === 'potionVend'
            ? game.metPotionEnVente(ws.addr, m.cle, m.qte)
            : game.retirePotionDeLaVente(ws.addr, m.cle, m.qte);
          persistSoon();
        } catch (e) { err = e.message; }
        return send(ws, { type: 'potionMarche',
                          ...(r || game.potionsMarche(ws.addr)),
                          potions: game.potionsPour(ws.addr),
                          fioles: game.fiolesPour(ws.addr),
                          balance: game.balanceStr(ws.addr),
                          error: err || undefined });
      }
      /* Une fiole de stat s'achete AU MARCHE et nulle part ailleurs : il n'y a
         pas de fond de la maison pour celles-la, et il ne doit pas y en avoir. */
      if (m.type === 'fioleAchat') {
        if (!ws.addr) return;
        let err = null, r = null;
        try { r = game.acheteFioleAuMarche(ws.addr, m.stat, m.qte); persistSoon(); }
        catch (e) { err = e.message; }
        return send(ws, { type: 'potionMarche',
                          ...(r || game.potionsMarche(ws.addr)),
                          potions: game.potionsPour(ws.addr),
                          fioles: game.fiolesPour(ws.addr),
                          balance: game.balanceStr(ws.addr),
                          error: err || undefined });
      }
      if (m.type === 'potionBoit') {
        if (!ws.addr) return;
        let r = null;
        try { r = game.boitPotion(ws.addr, m.cle); persistSoon(); }
        catch (e) { return send(ws, { type: 'equipable', ...game.equipablesPour(ws.addr),
                                      error: e.message }); }
        /* Si on est dans le monde, la vie soignee est celle du COMBAT — pas
           un chiffre d'interface. Hors du monde, la potion serait bue pour
           rien : on la refuse plutot que de la gaspiller en silence. */
        /* ---- LE MONDE OU L'ON EST, PAS « LE » MONDE ----
         * Cette ligne lisait `realm` — le monde ouvert — au lieu du monde du
         * joueur. Dans un donjon, elle ne trouvait donc personne : la potion
         * etait DEBITEE de la pile, et elle ne soignait rien. Bue dans
         * l'endroit le plus dur du jeu, au moment ou elle compte le plus.
         * C'est exactement la panne que `realmDe` existe pour empecher, et
         * c'etait le dernier endroit qui ne s'en servait pas. */
        const j = realmDe(ws).joueurs.get(ws.addr);
        let pv = null, mp = null;
        if (j && r.quoi === 'hp') { j.pv = Math.min(j.pvMax, j.pv + r.soigne); pv = j.pv; }
        /* La potion de mana rendait un chiffre d'interface et rien d'autre :
           la reserve du COMBAT ne bougeait pas. Tant que le mana ne servait a
           rien, ca ne se voyait pas ; maintenant qu'il paie le pouvoir du
           fruit, une potion bue pour rien serait dix $SWOGE jetes. */
        if (j && r.quoi === 'mp') { j.mp = Math.min(j.mpMax, j.mp + r.soigne); mp = j.mp; }
        return send(ws, { type: 'potionBue', ...r, pv, mp,
                          potions: game.potionsPour(ws.addr) });
      }
      if (m.type === 'rangeCoffre' || m.type === 'sortCoffre') {
        if (!ws.addr) return;
        let err = null;
        try {
          if (m.type === 'rangeCoffre') game.rangeAuCoffre(ws.addr, m.item);
          else game.sortDuCoffre(ws.addr, m.item);
          persistSoon();
        } catch (e) { err = e.message; }
        return send(ws, { type: 'equipable', ...game.equipablesPour(ws.addr),
                          error: err || undefined });
      }
      if (m.type === 'realmJoin') {
        if (!ws.addr) return;
        const p = game._p(ws.addr);
        /* Le skin PORTE, demande au moteur : un compte qui n'a jamais rien
           choisi porte celui qu'on offre. Lire le champ brut ferait repondre
           « no-character » a quelqu'un qui a un personnage — et un joueur a qui
           l'on refuse l'entree ne revient pas demander pourquoi. */
        const skin = game.skinActifDe(p);
        if (!skin || !game.possedeSkin(p, skin)) {
          return send(ws, { type: 'realmRefus', raison: 'no-character' });
        }
        const etat = game.personnageEtat(ws.addr, skin);
        if (!etat) return send(ws, { type: 'realmRefus', raison: 'no-character' });
        const fiche = ficheDeCombat(ws.addr, skin);
        /* ---- PAR QUELLE PORTE ----
         * Le client nomme SON monde, et c'est tout ce qu'il a le droit de
         * nommer : une cle inconnue retombe sur le monde par defaut plutot que
         * de refuser. Un client d'avant ce deploiement n'envoie rien du tout
         * et arrive donc exactement ou il arrivait hier — c'est la seule
         * facon de deployer ca sans mettre dehors ceux qui n'ont pas encore
         * recharge la page. */
        const cle = cleDeMonde(m.monde);
        const R = MONDES.get(cle);
        /* ---- ON N'EST QUE DANS UN SEUL MONDE A LA FOIS ----
         *
         * `realmPorte` et `realmSort` retirent le joueur du monde qu'ils
         * quittent. `realmJoin`, non — et rien n'empeche deux sockets du meme
         * compte (`byAddr` en accepte plusieurs, deliberement). Deux onglets
         * donnaient donc DEUX corps, l'un dans le monde vert et l'autre dans
         * le rouge, qui ramassaient dans le meme sac et versaient leur XP dans
         * le meme personnage : un butin double pour un seul joueur.
         *
         * Pire : le corps oublie pouvait mourir pendant qu'on jouait l'autre,
         * et `game.meurt` detruisait alors l'equipement de quelqu'un qui ne
         * regardait pas.
         *
         * On retire de TOUS les mondes, donjons compris — le corps oublie peut
         * etre n'importe ou — et on previent l'autre onglet. Sans ce message,
         * il continuerait d'afficher un monde ou il n'a plus de corps, fige sur
         * son dernier instantane, sans qu'un mot lui dise pourquoi. */
        for (const autre of realmClients) {
          if (autre === ws || autre.addr !== ws.addr) continue;
          autre.donjon = null; autre.monde = null;
          realmClients.delete(autre);
          if (autre.readyState === 1) send(autre, { type: 'realmSorti', raison: 'autre-onglet' });
        }
        for (const M of tousLesMondes()) M.quitte(ws.addr);
        /* ET LE DONJON DE CETTE SOCKET-CI. Sans cette remise a zero, un joueur
           qui entre depuis un donjon voyait `ws.monde` changer pendant que
           `realmDe(ws)` continuait de rendre le donjon : son corps naissait
           dans le monde ouvert et tous ses messages partaient dans l'autre
           simulation. */
        ws.donjon = null;
        ws.monde = cle;
        const j = R.rejoint(ws.addr, fiche);
        ws.realmSkin = skin;
        realmClients.add(ws);
        realmDernierMouv.set(ws.addr, Date.now());
        /* La carte et les armes partent A L'ENTREE, pas dans le `hello` : un
           joueur qui ne met jamais les pieds dans le monde n'a pas a
           telecharger sa description.
           ---- ET LE PLAN DU MONDE, S'IL EN A UN ----
           C'etait `null` en dur, parce qu'un monde ouvert n'avait jamais de
           forme a lui : seuls les donjons en avaient une. La ville de +18 en a
           une, et le `null` la lui aurait cachee — la page aurait recu ses
           blocs sans ses tuiles, donc les pates de maisons poses sur le sol du
           monde ouvert, sans bord et sans rue. On demande donc son plan au
           monde ou l'on entre, comme on le fait deja pour un donjon. */
        return send(ws, messageEntree(R, j, R.plan, cle));
      }
      /* ==================== ALLER MARCHER DANS UNE CARTE ====================
       *
       * Une carte de joueur devient un plan, et un plan devient une
       * simulation : c'est la meme route que celle d'un donjon, au generateur
       * pres. Elle est donc rangee dans la MEME table — la boucle de jeu, la
       * diffusion d'etat et la fermeture des simulations vides la parcourent
       * toute, et une carte oubliee par l'une des trois serait une carte ou
       * l'on marche sans que personne ne le sache.
       *
       * UNE SIMULATION PAR CARTE, partagee : deux personnes qui visitent la
       * meme carte s'y voient. Une par visiteur aurait fait un endroit
       * solitaire sans que rien ne l'annonce.
       *
       * La carte est LUE au moment ou la simulation nait. Celui qui la modifie
       * pendant qu'on la visite ne change donc rien sous les pieds de
       * personne ; sa retouche vaudra pour la prochaine visite, la simulation
       * disparaissant des que le dernier visiteur sort.
       */
      if (m.type === 'carteJoue') {
        if (!ws.addr) return;
        const k = game.carte(m.id);
        if (!k) return send(ws, { type: 'carte', error: 'carte inconnue', code: 'inconnue' });
        /* Sans point de depart, on ne saurait pas ou poser le visiteur — et le
           deviner l'aurait pose dans un mur une fois sur deux. */
        if (!k.depart) {
          return send(ws, { type: 'carte', error: 'carte sans depart', code: 'sansDepart' });
        }
        const p = game._p(ws.addr);
        const skin = game.skinActifDe(p);
        if (!skin || !game.possedeSkin(p, skin)) {
          return send(ws, { type: 'realmRefus', raison: 'no-character' });
        }
        const fiche = ficheDeCombat(ws.addr, skin);
        if (!fiche) return send(ws, { type: 'realmRefus', raison: 'no-character' });
        const porte = 'carte:' + k.id;
        let d = [...donjons.values()].find((x) => x.porte === porte);
        if (!d && donjons.size >= DONJONS_MAX) {
          return send(ws, { type: 'realmPorteRefus', raison: 'trop-de-donjons' });
        }
        if (!d) {
          let R;
          try {
            /* AUCUN tirage d'objet : une carte n'a pas de creatures, donc rien
               ne tombe. Le jour ou elle en aura, ce sera cette ligne-ci qui
               dira ce qu'on a le droit d'y ramasser. */
            R = new Realm({ plan: monde.planDeCarte(k) });
          } catch (e) {
            console.error('[carte]', e && e.message);
            return send(ws, { type: 'realmPorteRefus', raison: 'server error' });
          }
          d = { id: donjonSuivant++, realm: R, nom: k.nom, porte,
                carte: cleDeMonde(ws.monde), retour: null };
          donjons.set(d.id, d);
        }
        /* ---- ON N'EST QUE DANS UNE SEULE SIMULATION A LA FOIS ----
         * Meme precaution que `realmJoin`, et pour la meme raison : deux
         * onglets du meme compte donnaient deux corps qui ramassaient dans le
         * meme sac, et celui qu'on ne regarde pas peut mourir. */
        for (const autre of realmClients) {
          if (autre === ws || autre.addr !== ws.addr) continue;
          autre.donjon = null; autre.monde = null;
          realmClients.delete(autre);
          if (autre.readyState === 1) send(autre, { type: 'realmSorti', raison: 'autre-onglet' });
        }
        for (const M of tousLesMondes()) M.quitte(ws.addr);
        ws.monde = null;
        ws.donjon = d.id;
        ws.realmSkin = skin;
        realmClients.add(ws);
        const j = d.realm.rejoint(ws.addr, fiche);
        realmDernierMouv.set(ws.addr, Date.now());
        return send(ws, messageEntree(d.realm, j, d.realm.plan, porte));
      }

      /* ==================== L'ARENE, DEPUIS LE NEXUS ====================
       *
       * DEMANDE : « mettre le portail du donjon a cote du portail PvP rouge,
       * pour qu'on puisse y rentrer depuis le nexus et le refaire en boucle ».
       *
       * ---- POURQUOI CE N'EST PAS UN `realmJoin` ----
       *
       * Les portes du nexus menent a des MONDES OUVERTS — trois simulations
       * permanentes que tout le monde partage (`MONDES`). Y brancher l'Arene
       * en aurait fait une salle unique pour tous les joueurs, avec UN champion
       * que le premier arrive tue et que les autres trouvent mort. « Le refaire
       * en boucle » demande l'inverse : une salle par joueur, neuve a chaque
       * fois.
       *
       * On passe donc par la Map des donjons, avec une porte nommee
       * `arena:<adresse>` — exactement le patron de `carteJoue`, qui cree deja
       * une simulation instanciee sans passer par la table des donjons.
       *
       * ---- ET CE N'EST PAS UNE IMPRIMANTE A RELIQUES ----
       *
       * Verifie avant d'ecrire : `_tireDuLot` filtre sur les exemplaires
       * RESTANTS et rend `null` quand le plafond est atteint. Les quatre
       * reliques de l'Arene existent a quatre exemplaires chacune — seize au
       * total, jamais plus, quel que soit le nombre de passages. La boucle est
       * donc une course a seize pieces, pas une source infinie, et le plafond
       * la ferme tout seul sans qu'on ait a poser un delai par-dessus.
       */
      if (m.type === 'arenePorte') {
        if (!ws.addr) return;
        const p = game._p(ws.addr);
        const skin = game.skinActifDe(p);
        if (!skin || !game.possedeSkin(p, skin)) {
          return send(ws, { type: 'realmRefus', raison: 'no-character' });
        }
        const fiche = ficheDeCombat(ws.addr, skin);
        if (!fiche) return send(ws, { type: 'realmRefus', raison: 'no-character' });
        /* UNE SALLE PAR JOUEUR : la porte porte son adresse. Deux joueurs qui
           entrent en meme temps ont chacun leur champion ; un joueur qui
           ressort et revient retrouve la SIENNE tant qu'elle vit, ce qui evite
           de regenerer un plan a chaque aller-retour. */
        const porte = 'arena:' + String(ws.addr).toLowerCase();
        let d = [...donjons.values()].find((x) => x.porte === porte);
        if (!d && donjons.size >= DONJONS_MAX) {
          return send(ws, { type: 'realmPorteRefus', raison: 'trop-de-donjons' });
        }
        if (!d) {
          let R;
          try {
            R = new Realm({
              plan: monde.planDeDonjon('arena', Math.random),
              /* Le meme aiguillage que la porte du monde ouvert : une relique
                 vient du lot de l'Arene, le reste du tirage ordinaire. Ecrit
                 deux fois parce que les deux entrees construisent leur Realm
                 separement — le jour ou il y en aura une troisieme, ce sera le
                 moment de le sortir dans une fonction. */
              tireObjet: (r, a, garanti) => (String(r) === 'relique'
                ? game.tireButinDonjon(r, a, 'arena')
                : (garanti ? game.tireButinGaranti(r, a) : game.tireButin(r, a))),
            });
          } catch (e) {
            console.error('[arene]', e && e.message);
            return send(ws, { type: 'realmPorteRefus', raison: 'server error' });
          }
          /* `retour: null` — on vient du nexus, pas d'un monde ouvert. C'est ce
             qui fait que `realmSort` rend au nexus au lieu de chercher des
             coordonnees qui n'existent pas. */
          d = { id: donjonSuivant++, realm: R, nom: 'arena', porte,
                carte: null, retour: null };
          donjons.set(d.id, d);
        }
        /* Meme precaution que partout ailleurs : un seul corps par compte. */
        for (const autre of realmClients) {
          if (autre === ws || autre.addr !== ws.addr) continue;
          autre.donjon = null; autre.monde = null;
          realmClients.delete(autre);
          if (autre.readyState === 1) send(autre, { type: 'realmSorti', raison: 'autre-onglet' });
        }
        for (const M of tousLesMondes()) M.quitte(ws.addr);
        ws.monde = null;
        ws.donjon = d.id;
        ws.realmSkin = skin;
        realmClients.add(ws);
        const j = d.realm.rejoint(ws.addr, fiche);
        realmDernierMouv.set(ws.addr, Date.now());
        return send(ws, messageEntree(d.realm, j, d.realm.plan, porte));
      }

      /* ==================== FRANCHIR LA PORTE ====================
       *
       * Le client dit « j'entre », et RIEN d'autre : ni quel portail, ni ou il
       * se trouve. Laisser nommer le portail aurait suffi a entrer dans un
       * donjon depuis l'autre bout de la carte, et un donjon est exactement ce
       * qu'on aurait interet a atteindre sans le meriter.
       *
       * On ne verifie pas non plus que c'est SON portail. Une porte appartient
       * au sol, comme un sac : le premier arrive entre. Un portail reserve a
       * celui qui l'a ouvert serait la seule chose du monde qui appartienne a
       * quelqu'un, et il faudrait alors dire ce qui arrive quand ce joueur
       * meurt, se deconnecte, ou n'entre pas.
       */
      if (m.type === 'realmPorte') {
        if (!ws.addr || !realmClients.has(ws)) return;
        /* Deja dedans : on ne s'enfonce pas d'un donjon dans un autre. */
        if (ws.donjon) return send(ws, { type: 'realmPorteRefus', raison: 'deja-dedans' });
        /* Dans le monde OU L'ON EST. C'etait `realm` en dur : une porte
           ouverte dans le monde rouge n'aurait rien trouve sous les pieds, et
           le joueur aurait vu « pas-de-portail » debout sur un portail. */
        const porte = realmDe(ws).portailSousLesPieds(ws.addr);
        if (!porte) return send(ws, { type: 'realmPorteRefus', raison: 'pas-de-portail' });
        /* Une porte de RETOUR posee dans le monde ouvert ne mene nulle part :
           elle est deja arrivee. Sans ce refus, le bouton « ENTER » se serait
           affiche dessus et n'aurait rien fait. */
        if (!porte.donjon) return send(ws, { type: 'realmPorteRefus', raison: 'pas-de-portail' });
        const skin = ws.realmSkin;
        const fiche = skin ? ficheDeCombat(ws.addr, skin) : null;
        if (!fiche) return send(ws, { type: 'realmPorteRefus', raison: 'no-character' });

        /* ---- UNE PORTE, UN DONJON ----
         * Deux joueurs qui franchissent la MEME porte arrivent au meme
         * endroit — c'est ce qui fait qu'on peut s'y donner rendez-vous. Une
         * simulation par joueur aurait rendu le donjon solitaire sans que rien
         * ne l'annonce : on serait entre a deux et l'on se serait retrouve
         * seul, chacun persuade que l'autre a menti. */
        let d = [...donjons.values()].find((x) => x.porte === porte.id);
        /* ---- LE PLAFOND NE COMPTE QUE POUR EN OUVRIR UN NOUVEAU ----
         * Il etait verifie AVANT cette recherche. Consequence : quand les
         * vingt-quatre places etaient prises, on ne pouvait plus REJOINDRE un
         * ami deja dedans — alors qu'entrer dans un donjon qui existe deja ne
         * cree strictement rien. Le refus disait « trop de donjons » a
         * quelqu'un qui n'en demandait aucun, et il tombait precisement au
         * moment ou le serveur est plein, c'est-a-dire quand il y a le plus de
         * monde avec qui jouer.
         * Le plafond protege le NOMBRE DE SIMULATIONS. Il n'a donc rien a
         * dire tant qu'on n'en demande pas une de plus. */
        if (!d && donjons.size >= DONJONS_MAX) {
          return send(ws, { type: 'realmPorteRefus', raison: 'trop-de-donjons' });
        }
        if (!d) {
          let R;
          try {
            R = new Realm({
              plan: monde.planDeDonjon(porte.donjon, Math.random),
              /* ---- LE BUTIN DU DONJON EST UN AUTRE LOT ----
               * C'est ici, et nulle part ailleurs, que « les objets du donjon
               * ne tombent que dans le donjon » s'ecrit. Pas un drapeau a
               * promener de fonction en fonction : la simulation du donjon a
               * ete CONSTRUITE avec une autre facon de tirer, et celle du monde
               * ouvert ne la connait pas. Rien a oublier de verifier. */
              tireObjet: (r, a, garanti) => (String(r) === 'relique'
                /* LE DONJON OU L'ON EST, passe au tirage : certaines pieces
                   n'appartiennent qu'a un lieu, et c'est ici — le seul endroit
                   qui sache lequel — qu'on peut le lui dire. */
                ? game.tireButinDonjon(r, a, porte.donjon)
                : (garanti ? game.tireButinGaranti(r, a) : game.tireButin(r, a))),
            });
          } catch (e) {
            console.error('[donjon]', e && e.message);
            return send(ws, { type: 'realmPorteRefus', raison: 'server error' });
          }
          d = { id: donjonSuivant++, realm: R, nom: porte.donjon, porte: porte.id,
                /* ---- ET DE QUELLE CARTE IL DEPEND ----
                 * Un donjon n'est pas un lieu du jeu, c'est une porte percee
                 * DANS un monde. Sans cette cle, ressortir ramenait toujours
                 * dans le monde vert : on entrait dans un donjon depuis le
                 * monde rouge et l'on en sortait ailleurs, aux memes
                 * coordonnees, avec un sac plein de legendaires et sans avoir
                 * eu a extraire. La porte de sortie serait devenue la
                 * meilleure facon de tricher. */
                carte: cleDeMonde(ws.monde),
                /* Ou l'on ressort. Garde ICI et pas sur le portail : le portail
                   se referme au bout de ses trois minutes, et il ne doit pas
                   emporter la sortie de ceux qui sont dedans. */
                retour: { x: porte.x, y: porte.y } };
          donjons.set(d.id, d);
        }

        /* La vie et le mana traversent avec le joueur. Sans ca, franchir une
           porte aurait soigne — et le meilleur usage du donjon le plus dur du
           jeu aurait ete d'entrer et de ressortir aussitot. */
        const De = realmDe(ws);
        const avant = De.joueurs.get(ws.addr);
        const etat = avant ? { pv: avant.pv, mp: avant.mp } : {};
        De.quitte(ws.addr);
        const j = d.realm.rejoint(ws.addr, fiche, etat);
        ws.donjon = d.id;
        realmDernierMouv.set(ws.addr, Date.now());
        return send(ws, messageEntree(d.realm, j, d.realm.plan, d.carte));
      }

      /* ---- ET RESSORTIR ----
       * Par la porte du sas, ou par la mort — mais la mort passe par
       * `ev.morts`, qui remet `ws.donjon` a zero de son cote. Ici, c'est le
       * retour volontaire : on rentre dans le monde LA OU la porte s'est
       * ouverte, pas au bord de la carte. Ressortir a l'autre bout du monde
       * aurait fait du donjon un aller simple. */
      if (m.type === 'realmSort') {
        if (!ws.addr || !realmClients.has(ws)) return;
        const d = ws.donjon ? donjons.get(ws.donjon) : null;
        if (!d) return send(ws, { type: 'realmPorteRefus', raison: 'pas-dedans' });
        const skin = ws.realmSkin;
        const fiche = skin ? ficheDeCombat(ws.addr, skin) : null;
        if (!fiche) return send(ws, { type: 'realmPorteRefus', raison: 'no-character' });
        const avant = d.realm.joueurs.get(ws.addr);
        /* ---- UNE SIMULATION SANS MONDE D'ORIGINE REND AU NEXUS ----
         *
         * `d.retour` porte les coordonnees de la porte par laquelle on est
         * entre. Deux entrees n'en ont pas : l'Arene ouverte depuis le nexus,
         * et les cartes de joueur (`carteJoue`, qui pose `retour: null` depuis
         * toujours). La ligne d'en dessous lisait `d.retour.x` sans regarder :
         * pour une carte, sortir LEVAIT — un plantage latent que personne
         * n'avait rencontre parce que le bouton EXIT y est cache.
         *
         * Quand il n'y a pas de monde d'ou l'on vient, il n'y en a pas non
         * plus ou retourner : on quitte la simulation et le client revient au
         * nexus, exactement comme `realmLeave`. */
        if (!d.retour) {
          d.realm.quitte(ws.addr);
          ws.donjon = null; ws.monde = null;
          realmClients.delete(ws);
          realmDernierMouv.delete(ws.addr);
          return send(ws, { type: 'realmSorti' });
        }
        const etat = { x: d.retour.x, y: d.retour.y,
                       pv: avant ? avant.pv : undefined,
                       mp: avant ? avant.mp : undefined };
        d.realm.quitte(ws.addr);
        ws.donjon = null;
        /* On ressort dans le monde D'OU LA PORTE A ETE OUVERTE. Le donjon le
           sait depuis qu'on l'a cree ; le lire sur `ws.monde` marcherait aussi
           aujourd'hui, mais ce serait faire confiance a un champ que la mort
           et la deconnexion effacent — la porte, elle, ne l'oublie pas. */
        const cle = cleDeMonde(d.carte);
        const Vers = MONDES.get(cle);
        ws.monde = cle;
        const j = Vers.rejoint(ws.addr, fiche, etat);
        realmDernierMouv.set(ws.addr, Date.now());
        /* Le plan du monde OU L'ON RESSORT, et pas `null` : on peut avoir
           ouvert une porte de donjon depuis la ville, et en ressortir sans sa
           forme aurait rendu une ville sans rues — les memes blocs, mais poses
           sur la plaine. */
        return send(ws, messageEntree(Vers, j, Vers.plan, cle));
      }

      /* ---- REJOINDRE UN AMI ----
       *
       * Trois refus, et chacun protege quelque chose de different :
       *
       *  - PAS D'AMITIE, PAS DE SAUT. Sans ce verrou, n'importe qui se pose a
       *    cote de n'importe qui : on traverse la carte gratuitement, et
       *    l'anneau de lave s'atteint au niveau trois en cliquant un nom.
       *  - PAS LE MEME MONDE, PAS DE SAUT. On ne se teleporte pas DANS un
       *    donjon : il s'ouvre en abattant Optimus, et y entrer par la liste
       *    des amis rendrait cette porte decorative. Le refus est structurel —
       *    on compare les deux simulations, pas un drapeau qu'on pourrait
       *    oublier de poser.
       *  - PAS DANS LE NEXUS. Il n'y a rien a traverser dans un hall, et le
       *    joueur n'est meme pas dans une simulation de combat : la question
       *    ne se pose pas.
       *
       * On arrive A COTE et non dessus : deux personnages exactement
       * superposes ne se distinguent plus, et celui qui saute masquerait celui
       * qu'il vient rejoindre. */
      if (m.type === 'realmRejoint') {
        if (!ws.addr || !realmClients.has(ws)) return;
        const cible = String(m.addr || '').toLowerCase();
        if (!cible || cible === ws.addr)
          return send(ws, { type: 'realmRejointRefus', raison: 'no-one' });
        if (!game.sontAmis(ws.addr, cible))
          return send(ws, { type: 'realmRejointRefus', raison: 'pas-ami' });
        const R = realmDe(ws);
        const moi = R.joueurs.get(ws.addr);
        const lui = R.joueurs.get(cible);
        /* Absent de MA simulation : il est ailleurs — un autre donjon, le
           Nexus, ou deconnecte. Une seule reponse pour les trois, parce que du
           point de vue du joueur c'est la meme chose : il n'est pas la. */
        if (!moi || !lui)
          return send(ws, { type: 'realmRejointRefus', raison: 'pas-la' });
        const a = Math.random() * Math.PI * 2;
        const d = monde.PORTAIL.rayon;
        let x = lui.x + Math.cos(a) * d, y = lui.y + Math.sin(a) * d;
        /* Jamais dans un rocher : on retombe sur lui plutot que dans la
           pierre, quitte a se superposer une seconde. */
        if (monde.bloque(R.obstacles, x, y, 22)) { x = lui.x; y = lui.y; }
        /* Dans la carte, quel que soit l'endroit. La distinction « avec plan /
           sans plan » etait ecrite ici avec DEUX BRANCHES IDENTIQUES : elle ne
           distinguait donc rien, et elle laissait croire qu'une regle
           particuliere existait pour les donjons. Un plan tient de toute facon
           a l'interieur de la carte — c'est ce qui permet a la page de le
           cadrer — et ce qui borne vraiment le saut, c'est le bloc juste
           au-dessus : on ne se pose pas dans la pierre. */
        x = Math.max(40, Math.min(monde.MONDE.w - 40, x));
        y = Math.max(40, Math.min(monde.MONDE.h - 40, y));
        moi.x = x; moi.y = y;
        realmDernierMouv.set(ws.addr, Date.now());
        return send(ws, { type: 'realmRejoint', addr: cible, x: Math.round(x), y: Math.round(y),
                          nom: lui.nom || null });
      }
      /* ---- ALLER A UNE BALISE ----
       * Le client nomme un NUMERO de salle, rien d'autre : ni ou elle est, ni
       * si elle est allumee. Les deux se tranchent ici. Le laisser envoyer des
       * coordonnees aurait fait de la balise une teleportation libre — et
       * c'est exactement ce qu'un joueur aurait interet a obtenir. */
      if (m.type === 'realmBalise') {
        if (!ws.addr || !realmClients.has(ws)) return;
        /* Pas dans un donjon : il n'a pas de salles gardees, et en sortir par
           une balise contournerait la porte du retour. */
        if (ws.donjon) return send(ws, { type: 'realmBaliseRefus', raison: 'donjon' });
        const r = realmDe(ws).vaALaBalise(ws.addr, m.i);
        if (!r) return send(ws, { type: 'realmBaliseRefus', raison: 'eteinte' });
        realmDernierMouv.set(ws.addr, Date.now());
        return send(ws, { type: 'realmBalise', ...r });
      }
      if (m.type === 'realmLeave') {
        if (!ws.addr) return;
        realmDe(ws).quitte(ws.addr);
        ws.donjon = null;
        /* APRES le `quitte` : c'est `ws.monde` qui dit de quel monde on retire
           le joueur. L'effacer avant l'aurait retire du monde vert alors qu'il
           etait dans le rouge, ou il serait reste pour toujours — un fantome
           que les autres continuent de voir bouger. */
        ws.monde = null;
        realmClients.delete(ws);
        realmDernierMouv.delete(ws.addr);
        return send(ws, { type: 'realmSorti' });
      }
      /* ---- RAMASSER ----
       * Le client dit « je ramasse », rien d'autre : ni quel sac, ni ce qu'il
       * contient. La distance, le choix du sac et le contenu se tranchent
       * ici. Laisser le client nommer le sac aurait suffi a s'attribuer
       * n'importe quoi depuis l'autre bout de la carte — et les sacs sont
       * exactement ce qu'on aurait interet a voler. */
      if (m.type === 'realmRamasse') {
        if (!ws.addr || !realmClients.has(ws)) return;
        return ramassePlace(ws, m.i, m.place);
      }
      /* ---- DEPOSER ----
       * L'autre moitie de l'echange : on pose une piece du sac par terre. Elle
       * rejoint le sac sur lequel on se tient, ou en cree un brun. La place
       * n'est pas nommee — c'est le sol qui decide ou elle tombe. */
      if (m.type === 'realmDepose') {
        if (!ws.addr || !realmClients.has(ws)) return;
        /* ---- UNE FIOLE SE JETTE COMME UNE PIECE ----
         * La page nomme une case du sac, et une fiole s'y nomme « st:att » :
         * elle n'a pas d'identifiant de catalogue, c'est une stat. `poseAuSol`
         * lisait donc NaN et refusait avec « Unknown item » — on pouvait
         * ramasser une fiole et ne plus jamais s'en defaire autrement qu'en la
         * buvant. Un sac de huit places dont une case ne se vide pas est un sac
         * de sept places.
         * Le prefixe est la SEULE facon de distinguer les deux, et il vient de
         * la page qui l'a lu sur la case — pas d'une devinette sur la forme du
         * nombre. */
        const fiole = /^st:/.test(String(m.item)) ? String(m.item).slice(3) : null;
        /* Et l'oeuf, troisieme forme de clef : « oe:<espece> ». Comme la
           fiole, il n'a pas d'identifiant de catalogue — il ne s'achete pas et
           ne se vend pas. */
        const oeuf = /^oe:/.test(String(m.item)) ? String(m.item).slice(3) : null;
        let sorti = null;
        try {
          sorti = oeuf ? game.poseOeufAuSol(ws.addr, oeuf)
                : fiole ? game.poseFioleAuSol(ws.addr, fiole)
                        : game.poseAuSol(ws.addr, m.item);
        }
        catch (e) { return send(ws, { type: 'realmDepose', refus: e.message }); }
        /* La piece part au sol avec sa FICHE ENTIERE — nom, image, bonus,
           degats, couleur : realm.js n'a aucune raison de connaitre la
           boutique, et les retrouver a chaque envoi d'etat les recalculerait
           dix fois par seconde et par client. `poseAuSol` la construit deja,
           exactement comme pour une piece qui tombe d'un monstre. */
        const r = realmDe(ws).depose(ws.addr, sorti, null);
        if (!r || r.refuse) {
          /* Le sol n'en a pas voulu : on REMET la piece dans le sac. Sans ce
             retour, un sac au sol plein ferait disparaitre l'objet — et il
             aurait ete pris au joueur avant qu'on sache s'il y avait la place. */
          try {
            if (oeuf) game.prendOeuf(ws.addr, oeuf);
            else if (fiole) game.prendFiole(ws.addr, fiole);
            else game.prendDuSol(ws.addr, m.item);
          } catch (e) {}
          return send(ws, { type: 'realmDepose', refus: (r && r.raison) || 'refuse' });
        }
        persistSoon();
        return send(ws, { type: 'realmDepose', ...sorti, id: r.id, sac: r.sac,
                          sacJoueur: game.sacPour(ws.addr) });
      }
      if (m.type === 'realmMove') {
        if (!ws.addr || !realmClients.has(ws)) return;
        const t = Date.now();
        const avant = realmDernierMouv.get(ws.addr) || t;
        realmDernierMouv.set(ws.addr, t);
        realmDe(ws).bouge(ws.addr, m.x, m.y,
                    NEXUS_DIRS.has(m.dir) ? m.dir : 'down',
                    NEXUS_ANIMS.has(m.anim) ? m.anim : 'idle',
                    (t - avant) / 1000);
        return;
      }
      if (m.type === 'realmTir') {
        if (!ws.addr || !realmClients.has(ws)) return;
        const a = Number(m.a);
        if (!Number.isFinite(a)) return;
        /* ---- LE TIR PART D'OU LE JOUEUR SE TROUVE ----
         *
         * Il partait de la derniere position ANNONCEE, et elle date d'au plus
         * 120 ms — le rythme auquel la page envoie ses pas. A l'arret, c'est
         * la meme position et tout se passe bien. En COURANT a 220 unites par
         * seconde, ce sont vingt-six unites de retard, plus le reseau : le
         * projectile naissait derriere le personnage et sur l'angle vise
         * depuis l'avant. On visait juste et on ratait.
         *
         * La position voyage donc AVEC le tir, et elle passe par le meme
         * controle que les pas : `bouge` refuse une teleportation, applique
         * le ralentissement, la paralysie et les rochers. Ce n'est pas de la
         * confiance accordee au client — c'est le meme filtre, sur un
         * message de plus. */
        if (Number.isFinite(Number(m.x)) && Number.isFinite(Number(m.y))) {
          const t = Date.now();
          const avant = realmDernierMouv.get(ws.addr) || t;
          realmDernierMouv.set(ws.addr, t);
          /* Ni direction ni animation : tirer n'est pas marcher, et ecraser
             l'une des deux ferait patiner le personnage sur place. */
          realmDe(ws).bouge(ws.addr, Number(m.x), Number(m.y), null, null, (t - avant) / 1000);
        }
        realmDe(ws).tire(ws.addr, a);
        return;
      }
      /* La barre d'espace. Le client n'envoie RIEN d'autre que « j'appuie » :
         quelle cible, quels degats, combien de mana, c'est ici que ca se
         tranche — sinon la console suffirait a lancer un eclair par image.
         La reponse part toujours, meme sur un refus : une touche qui ne
         repond pas se lit comme un bug, pas comme un manque de mana. */
      if (m.type === 'realmPouvoir') {
        if (!ws.addr || !realmClients.has(ws)) return;
        const ev = { touches: [], kills: [] };
        const r = realmDe(ws).pouvoir(ws.addr, ev);
        if (!r) return;
        send(ws, { type: 'realmPouvoir', ...r });
        /* Un eclair qui tue rapporte l'XP par le meme chemin qu'une fleche :
           `gagneXpCombat`, pas un raccourci a cote. */
        for (const k of ev.kills) {
          try {
            const g = game.gagneXpCombat(k.addr, ws.realmSkin, k.xp);
            if (g) {
              send(ws, { type: 'realmKill', espece: k.espece, xp: k.xp,
                         total: g.total, niveau: g.niveau, monte: g.monte });
              if (g.monte) persistSoon();
            }
          } catch (e) { console.error('[realm pouvoir xp]', e && e.message); }
        }
        for (const t of ev.touches) {
          /* Le POINT du coup part avec : sans lui, la page sait qu'elle a touche
         mais pas OU, et ne peut poser aucun eclat. C'est ce qui faisait que
         le geste le plus frequent du jeu — tirer sur un monstre — ne
         produisait rien a l'ecran, seulement un son. */
      send(ws, { type: 'realmTouche', espece: t.espece, perte: t.perte, pv: t.pv,
                 /* QUI a frappe. `_familierAgit` pousse la morsure du compagnon
                    dans `ev.touches` comme nos propres tirs — c'est voulu, un
                    seul chemin d'affichage — et il la marque `familier`. Sans
                    ce champ sur le fil, la page ne peut pas distinguer les
                    deux : elle peindrait le chiffre du chien de la couleur des
                    notres, ou pire, deux fois. */
                 familier: t.familier || undefined,
                 x: Math.round(t.x), y: Math.round(t.y) });
        }
        return;
      }
      /* ---- LE CLASSEMENT DU MONDE ----
       * Les personnages VIVANTS, a l'XP. On y monte en tuant, on en tombe en
       * mourant — et c'est tout l'interet. */
      if (m.type === 'leaderboardMonde') {
        return send(ws, { type: 'leaderboardMonde',
                          ...game.classementMonde(ws.addr, Math.min(50, Number(m.n) || 20)),
                          prochain: game.prixMonde() });
      }
      /* Le classement du mois : qui a fait tourner le plus de volume. */
      if (m.type === 'leaderboard') {
        return send(ws, { type: 'leaderboard', ...game.classementMois(ws.addr, 50),
                          prix: game.prixClassement() });
      }
      if (m.type === 'referralClaim') {
        try {
          const r = game.reclameParrainage(ws.addr);
          persistSoon();
          return send(ws, { type: 'referralClaimed', ...r, ...game.parrainage(ws.addr) });
        } catch (e) { return send(ws, { type: 'error', error: e.message }); }
      }
      /* Le joueur a regarde ses envois recus : la pastille tombe. */
      if (m.type === 'seenTransfers') {
        game.vuTransferts(ws.addr); persistSoon();
        return send(ws, { type: 'unread', unread: 0 });
      }
      /* La photo de profil televersee. Elle n'est PAS ouverte a tous : elle
         s'affiche chez les autres joueurs, donc on demande d'avoir depose au
         moins une fois — ce qui donne un compte a qui parler si l'image pose
         probleme, et coute assez cher pour decourager le jetable. */
      if (m.type === 'avatarUpload') {
        try {
          if (!game.peutTeleverser(ws.addr))
            throw new Error('deposit once, or reach level 5, to upload your own picture');
          const r = avatars.enregistre(ws.addr, m.data);
          game._p(ws.addr).photo = true;
          persistSoon();
          send(ws, { type: 'profile', profile: game.profilPublic(ws.addr), prixNom: game.prixNom(ws.addr),
                     avatars: require('./game').Game.VISAGES, uploaded: r.octets });
          broadcast({ type: 'profilePublic', profile: game.profilPublic(ws.addr) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'avatarRemove') {
        avatars.supprime(ws.addr);
        game._p(ws.addr).photo = false;
        persistSoon();
        send(ws, { type: 'profile', profile: game.profilPublic(ws.addr), prixNom: game.prixNom(ws.addr),
                   avatars: require('./game').Game.VISAGES });
        broadcast({ type: 'profilePublic', profile: game.profilPublic(ws.addr) });
        return;
      }
      if (m.type === 'friendSearch') {
        return send(ws, { type: 'friendSearch', q: m.q || '',
                          results: game.chercheJoueurs(m.q, ws.addr, 8) });
      }
      if (m.type === 'friendRequest' || m.type === 'friendAccept' ||
          m.type === 'friendDecline' || m.type === 'friendRemove') {
        try {
          let etat, autre = null;
          if (m.type === 'friendRequest') { const r = game.amiDemande(ws.addr, m.address); etat = r.etat; autre = r.vers; }
          else if (m.type === 'friendAccept') { const r = game.amiAccepte(ws.addr, m.address); etat = r.etat; autre = r.avec; }
          else if (m.type === 'friendDecline') etat = game.amiRefuse(ws.addr, m.address);
          else etat = game.amiRetire(ws.addr, m.address);
          persistSoon();
          send(ws, { type: 'friends', friends: etat, pending: game.amisEnAttente(ws.addr) });
          /* L'autre doit voir la demande arriver SANS recharger : c'est tout
             l'interet d'une pastille de notification. */
          if (autre) toAddr(autre, { type: 'friends', friends: game.amis(autre),
                                     pending: game.amisEnAttente(autre),
                                     nouvelle: m.type === 'friendRequest' ? game._p(ws.addr).name : null });
          if (m.type === 'friendRemove' && m.address)
            toAddr(String(m.address).toLowerCase(), { type: 'friends',
              friends: game.amis(String(m.address).toLowerCase()),
              pending: game.amisEnAttente(String(m.address).toLowerCase()) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'transfer') {
        try {
          const r = game.transfere(ws.addr, m.address, m.amount);
          persistSoon();
          send(ws, { type: 'transferSent', ...r, balance: game.balanceStr(ws.addr) });
          // le destinataire voit son solde monter sans avoir a recharger
          toAddr(r.vers, { type: 'transferGot', amount: r.montant,
                           from: ws.addr, fromName: game._p(ws.addr).name,
                           unread: game.transfertsNonLus(r.vers),
                           balance: game.balanceStr(r.vers) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'history') {
        /* Les paris ne se servent PAS depuis le journal. Un pari change
           d'etat apres avoir ete ecrit — pose, puis gagne, perdu ou
           rembourse — et un journal ne se reecrit pas : la ligne « pose »
           dirait « en cours » pour toujours. On les prend donc dans le
           moteur, ou l'etat est celui d'aujourd'hui. */
        if (m.kind === 'bo' || m.kind === 'bs') {
          const regles = m.kind === 'bs';
          const tous = game.mesParis(ws.addr, 5000).filter((p) => !!p.regle === regles);
          /* Ici le curseur est un RANG dans la liste, pas une position dans
             un fichier : la liste est reconstruite a chaque demande. */
          const debut = Number.isFinite(Number(m.cursor)) ? Math.max(0, Number(m.cursor)) : 0;
          const page = tous.slice(debut, debut + Math.min(50, Number(m.limit) || 25));
          return send(ws, {
            type: 'history', kind: m.kind,
            items: page.map((p) => Object.assign({ k: 'pa' }, p)),
            cursor: debut + page.length,
            more: debut + page.length < tous.length,
            summary: { lignes: tous.length, mot: 'bet',
                       depuis: tous.length ? tous[tous.length - 1].t : null },
          });
        }
        const genres = { dep: 'dep', wd: 'wd', r: 'r', st: 'st', tr: 'tr' };
        const r = journal.lit(ws.addr, {
          genre: genres[m.kind] || null,
          /* `m.cursor` absent vaut « depuis la fin ». Attention : Number(null)
             rend 0, et 0 est une position VALIDE — le debut du fichier. Sans
             le test d'existence, une premiere demande sans curseur lisait
             « tout ce qui precede l'octet 0 », c'est-a-dire rien. */
          curseur: (m.cursor === null || m.cursor === undefined || !Number.isFinite(Number(m.cursor)))
            ? null : Number(m.cursor),
          limite: Number(m.limit) || 25,
        });
        return send(ws, { type: 'history', kind: m.kind || 'all',
                          items: r.evenements, cursor: r.curseur, more: r.encore,
                          summary: journal.resume(ws.addr) });
      }

      if (m.type === 'withdraw') {
        try {
          /* ---- ON SE MET A JOUR AVANT DE DEBITER ----
           * `bonDu` est ce qu'on a autorise et qu'on n'a pas vu partir. Le
           * serveur ne voit pas les transactions : le seul moment ou il peut
           * rattraper son retard est celui ou il parle deja de retrait. Sans
           * cette question, un joueur qui retire tous les mois verrait sa
           * creance s'empiler indefiniment dans le « du ». */
          if (chain.suitLesRetraits()) {
            try { game.noteRetireOnChain(ws.addr, await chain.withdrawnOnChain(ws.addr)); }
            catch (e) { /* la chaine est muette : on garde ce qu'on croyait */ }
          }
          const cumulative = game.requestWithdraw(ws.addr, m.amount);
          persistSoon(); // record the deducted balance + cumulative right away
          const voucher = await chain.signVoucher(ws.addr, cumulative);
          send(ws, { type: 'voucher', voucher, vault: cfg.VAULT_ADDRESS, balance: game.balanceStr(ws.addr) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      /* Y a-t-il un bon qui attend ? Cette route NE SIGNE RIEN et n'ouvre aucun
         portefeuille : elle sert au panneau de retrait a savoir s'il doit
         montrer le bouton. Le demander en signant aurait ouvert le
         portefeuille du joueur a chaque ouverture du panneau. */
      if (m.type === 'withdrawPending') {
        if (chain.suitLesRetraits()) {
          try { game.noteRetireOnChain(ws.addr, await chain.withdrawnOnChain(ws.addr)); }
          catch (e) { /* muette : on repond avec ce qu'on croyait */ }
        }
        const b = game.bonEnAttente(ws.addr);
        return send(ws, { type: 'bonAttente',
                          montant: ethers.utils.formatUnits(b.du, cfg.DECIMALS) });
      }
      /* ---- REDEMANDER LE BON QU'ON N'A PAS ENCAISSE ----
       *
       * Refuser dans son portefeuille, une transaction qui echoue, un onglet
       * ferme : le solde est deja parti, le bon expire au bout d'une heure, et
       * `withdraw` ne peut plus rien signer puisqu'il exige un solde. Le joueur
       * n'avait aucun recours qu'un nouveau depot.
       *
       * Cette route ne DEBITE RIEN. Elle resigne le cumul deja autorise — et
       * comme le contrat ne paie que l'ecart avec ce qui a deja ete tire, un
       * bon resigne ne peut pas payer un jeton de plus. */
      if (m.type === 'withdrawVoucher') {
        try {
          if (chain.suitLesRetraits()) {
            try { game.noteRetireOnChain(ws.addr, await chain.withdrawnOnChain(ws.addr)); }
            catch (e) { /* muette : on repond avec ce qu'on croyait */ }
          }
          const b = game.bonEnAttente(ws.addr);
          if (b.cumulative.lte(0)) throw new Error('you have no withdrawal to claim');
          if (b.du.lte(0)) throw new Error('your last withdrawal has already been claimed on-chain');
          const voucher = await chain.signVoucher(ws.addr, b.cumulative);
          send(ws, { type: 'voucher', voucher, vault: cfg.VAULT_ADDRESS,
                     enAttente: ethers.utils.formatUnits(b.du, cfg.DECIMALS),
                     balance: game.balanceStr(ws.addr) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      // ---- casino (jeux contre la banque) ----
      if (m.type === 'casinoState') return send(ws, { type: 'casino', state: game.casinoState(ws.addr) });
      if (m.type === 'casinoDeal') {
        try {
          const st = game.casinoDeal(ws.addr, String(m.game || ''), m.ante, m.side, m.jeton);
          persistSoon();
          // Une main peut se conclure des la donne (Pair Plus / bonus AA paye
          // alors que le joueur se couche) : le gain doit s'annoncer ici aussi.
          // Relecture du 12/10/2026 : game.casinoDeal rend aujourd'hui TOUJOURS
          // stage 'decide' (game.js) — branche morte, gardee pour le jour ou une
          // donne se conclurait d'elle-meme ; le gain partirait alors dans son jeton.
          if (st.stage === 'done' && st.result) notifyTableWin(ws.addr, st.game, st.result, st.jeton);
          send(ws, { type: 'casino', state: st, balance: game.balanceStr(ws.addr), betBalance: game.betBalanceStr(ws.addr) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'casinoDecide') {
        try {
          const st = game.casinoDecide(ws.addr, !!m.play);
          persistSoon();
          if (st.result) notifyTableWin(ws.addr, st.game, st.result, st.jeton);
          send(ws, { type: 'casino', state: st, balance: game.balanceStr(ws.addr),
                     betBalance: game.betBalanceStr(ws.addr), fairness: game.fairness(ws.addr) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }

      // ---- hi-lo ----
      if (m.type === 'hiloState') return send(ws, { type: 'hilo', state: game.hiloState(ws.addr) });
      if (m.type === 'hiloStart') {
        try {
          const st = game.hiloStart(ws.addr, m.bet, m.jeton);
          persistSoon();
          send(ws, { type: 'hilo', state: st, balance: game.balanceStr(ws.addr), betBalance: game.betBalanceStr(ws.addr) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'hiloStep') {
        try {
          const st = game.hiloStep(ws.addr, String(m.dir || ''));
          persistSoon();
          send(ws, { type: 'hilo', state: st, balance: game.balanceStr(ws.addr),
                     betBalance: game.betBalanceStr(ws.addr), fairness: game.fairness(ws.addr) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'hiloCashOut') {
        try {
          const st = game.hiloCashOut(ws.addr);
          persistSoon();
          // Le multiplicateur atteint est ce qui rend l'annonce interessante :
          // «+3000» dit combien, «x16.20 en 4 pas» dit comment.
          notifyTableWin(ws.addr, 'hilo', { net: st.net, staked: st.mise, payout: st.payout,
                                            note: `${st.multi.toFixed(2)}× in ${st.pas} step${st.pas > 1 ? 's' : ''}` }, st.jeton);
          send(ws, { type: 'hilo', state: st, balance: game.balanceStr(ws.addr),
                     betBalance: game.betBalanceStr(ws.addr), fairness: game.fairness(ws.addr) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }

      // ---- mines ----
      if (m.type === 'minesState') return send(ws, { type: 'mines', state: game.minesState(ws.addr) });
      if (m.type === 'minesStart') {
        try {
          const st = game.minesStart(ws.addr, m.bet, m.mines, m.jeton);
          persistSoon();
          send(ws, { type: 'mines', state: st, balance: game.balanceStr(ws.addr), betBalance: game.betBalanceStr(ws.addr) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'minesPick') {
        try {
          const st = game.minesPick(ws.addr, m.pos);
          persistSoon();
          send(ws, { type: 'mines', state: st, balance: game.balanceStr(ws.addr),
                     betBalance: game.betBalanceStr(ws.addr), fairness: game.fairness(ws.addr) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'minesCashOut') {
        try {
          const st = game.minesCashOut(ws.addr);
          persistSoon();
          // le nombre de bombes et de cases dit tout du risque pris
          notifyTableWin(ws.addr, 'mines', { net: st.net, staked: st.mise, payout: st.payout,
                                             note: `${st.multi.toFixed(2)}× on ${st.ouvertes.length} tile${st.ouvertes.length > 1 ? 's' : ''}, ${st.nbMines} mine${st.nbMines > 1 ? 's' : ''}` }, st.jeton);
          send(ws, { type: 'mines', state: st, balance: game.balanceStr(ws.addr),
                     betBalance: game.betBalanceStr(ws.addr), fairness: game.fairness(ws.addr) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }

      // ---- boulier ----
      if (m.type === 'boulierEtat') {
        send(ws, { type: 'boulier', etat: game.boulierEtat(Date.now(), ws.addr),
                   bareme: game.boulierBareme() });
        return;
      }
      if (m.type === 'boulierJoue') {
        try {
          const r = game.boulierInscrit(ws.addr, m.grids, Date.now());
          persistSoon();
          send(ws, { type: 'boulier', etat: r.etat, balance: game.balanceStr(ws.addr) });
          /* La salle change des qu'un joueur s'inscrit : le compteur, la mise
             totale et le classement bougent pour TOUT LE MONDE, pas seulement
             pour celui qui vient de payer. C'est la moitie de l'interet d'un
             tirage partage. */
          boulierDiffuse();
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }

      // ---- plinko ----
      if (m.type === 'plinkoDrop') {
        try {
          const r = game.plinkoDrop(ws.addr, m.bet, m.rows, m.risk, m.jeton);
          persistSoon();
          notifyTableWin(ws.addr, 'plinko', { net: r.net, staked: r.mise, payout: r.payout,
                                              note: `${r.multi.toFixed(2)}× on ${r.rangees} rows, ${r.risque} risk` }, r.jeton);
          send(ws, { type: 'plinko', drop: r, balance: game.balanceStr(ws.addr),
                     betBalance: game.betBalanceStr(ws.addr), fairness: game.fairness(ws.addr) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }

      // ---- swoge le chenil ----
      if (m.type === 'chenilSpin') {
        try {
          const r = game.chenilSpin(ws.addr, m.bet, m.jeton);
          persistSoon();
          notifyTableWin(ws.addr, 'chenil', { net: r.net, staked: r.mise, payout: r.payout,
                                              note: r.ouvre
                                                ? `${r.multi.toFixed(2)}× · ${r.toursGratuits} free spins`
                                                : `${r.multi.toFixed(2)}×` }, r.jeton);
          send(ws, { type: 'chenil', tour: r, balance: game.balanceStr(ws.addr),
                     betBalance: game.betBalanceStr(ws.addr), fairness: game.fairness(ws.addr) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }

      // ---- dead or doge ----
      if (m.type === 'dodSpin') {
        try {
          const r = game.dodSpin(ws.addr, m.bet, m.jeton);
          persistSoon();
          notifyTableWin(ws.addr, 'dod', { net: r.net, staked: r.mise, payout: r.payout,
                                           note: r.mode
                                             ? `${r.multi.toFixed(2)}× · ${r.mode === 'deader' ? 'Deader' : 'Dead'} Spins`
                                             : `${r.multi.toFixed(2)}×` }, r.jeton);
          send(ws, { type: 'dod', tour: r, balance: game.balanceStr(ws.addr),
                     betBalance: game.betBalanceStr(ws.addr), fairness: game.fairness(ws.addr) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'dodAchat') {
        try {
          const r = game.dodAchat(ws.addr, m.bet, m.cran, m.jeton);
          persistSoon();
          notifyTableWin(ws.addr, 'dod', { net: r.net, staked: r.cout, payout: r.payout,
                                           note: `${r.cran} bought · ${r.multi.toFixed(2)}×` }, r.jeton);
          send(ws, { type: 'dod', tour: r, balance: game.balanceStr(ws.addr),
                     betBalance: game.betBalanceStr(ws.addr), fairness: game.fairness(ws.addr) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }

      // ---- bonanza ----
      if (m.type === 'bonanzaSpin') {
        try {
          const r = game.bonanzaSpin(ws.addr, m.bet, m.jeton);
          persistSoon();
          notifyTableWin(ws.addr, 'bonanza', { net: r.net, staked: r.mise, payout: r.payout,
                                               note: r.toursGratuits
                                                 ? `${r.multi.toFixed(2)}× with ${r.toursGratuits} free spins`
                                                 : `${r.multi.toFixed(2)}×` }, r.jeton);
          send(ws, { type: 'bonanza', tour: r, balance: game.balanceStr(ws.addr),
                     betBalance: game.betBalanceStr(ws.addr), fairness: game.fairness(ws.addr) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }

      // ---- bonanza : l'achat du bonus ----
      if (m.type === 'bonanzaAchat') {
        try {
          const r = game.bonanzaAchat(ws.addr, m.bet, m.jeton);
          persistSoon();
          notifyTableWin(ws.addr, 'bonanza', { net: r.net, staked: r.cout, payout: r.payout,
                                               note: `bonus bought · ${r.multi.toFixed(2)}×` }, r.jeton);
          send(ws, { type: 'bonanza', tour: r, balance: game.balanceStr(ws.addr),
                     betBalance: game.betBalanceStr(ws.addr), fairness: game.fairness(ws.addr) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }

      // ---- crash ----
      if (m.type === 'crashBet') {
        try {
          const r = game.crashMise(ws.addr, m.bet, m.auto, Date.now(), m.jeton);
          send(ws, { type: 'crashBet', ...r });
          // La table est le spectacle : les autres doivent voir la mise arriver.
          broadcast({ type: 'crashJoueur', addr: ws.addr, name: game._p(ws.addr).name,
                      mise: r.mise, auto: r.auto, manche: r.manche });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'crashCashOut') {
        try {
          const ev = game.crashRetrait(ws.addr, Date.now());
          crashDiffuse(ev);
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'crashState') {
        return send(ws, { type: 'crash', ...game.crashEtat(Date.now(), ws.addr) });
      }

      // ---- connect 4 (un contre un) ----
      if (m.type === 'p4Create') {
        try {
          const partie = game.p4Creer(ws.addr, m.bet, Date.now());
          persistSoon();
          // le solde accompagne la reponse : sans lui, le joueur voit sa table
          // creee mais son solde inchange, et croit que la mise n'est pas partie
          send(ws, { type: 'p4Match', match: game.p4Etat(partie.id, Date.now()),
                     balance: game.balanceStr(ws.addr) });
          p4DiffuseLobby();
          /* On previent le canal : une table sans adversaire ne sert a rien, et
             c'est la seule facon qu'un joueur seul trouve quelqu'un.
             AVEC L'IMAGE DU JEU, comme les annonces de gain. Une table qui
             attend est le seul message du canal qui demande une reponse tout
             de suite — deux lignes de texte au milieu d'annonces illustrees
             passaient inapercues, et une table que personne ne rejoint finit
             par etre annulee. */
          tg.notifyPhoto(imageJeu('p4'),
                    `\u2694\ufe0f <b>Connect 4</b>\n${escHtml(game._p(ws.addr).name)} is waiting for an opponent\n` +
                    `Stake <b>${fmtAmt(String(partie.mise))} $SWOGE</b> \u00b7 winner takes the pot`);
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'p4Join') {
        try {
          /* `duelRejoindre` rend `{ partie, retirees }` depuis que le morpion
             et les dames partagent ce chemin. Lire la reponse comme si elle
             etait la partie prenait bien les deux mises, puis jetait avant
             d'avoir prevenu qui que ce soit : la table demarrait pour de vrai,
             sans que personne ne voie le plateau. */
          const { partie } = game.p4Rejoindre(ws.addr, m.id, Date.now());
          persistSoon();
          p4Pousse(partie);
          p4DiffuseLobby();
          // le solde a pu changer deux fois : la mise part, et une table a soi
          // qu'on abandonne en s'asseyant ici est remboursee
          send(ws, { type: 'balance', balance: game.balanceStr(ws.addr) });
          for (const a of partie.joueurs) if (a) p4PousseInvites(a);
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      /* La revanche : une table nominative, adressee au seul adversaire de la
         partie qu'on vient de finir, avec une somme qu'on choisit. */
      if (m.type === 'p4Rematch') {
        try {
          const partie = game.p4Revanche(ws.addr, m.id, m.bet, Date.now());
          persistSoon();
          send(ws, { type: 'p4Match', match: game.p4Etat(partie.id, Date.now()),
                     balance: game.balanceStr(ws.addr) });
          p4PousseInvites(partie.reserve);
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'p4Cancel') {
        try {
          const partie = game.p4Annuler(ws.addr, m.id, Date.now());
          persistSoon();
          send(ws, { type: 'p4Match', match: game.p4Etat(partie.id, Date.now()),
                     balance: game.balanceStr(ws.addr) });
          if (partie.reserve) p4PousseInvites(partie.reserve);
          else p4DiffuseLobby();
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'p4Invites') return p4PousseInvites(ws.addr);
      if (m.type === 'p4Play') {
        try {
          /* Le Connect 4 nomme sa colonne `col` la ou les cinq autres duels
             envoient `coup`. On accepte les deux : la page d'entrainement est
             la meme page, et lui demander de changer de vocabulaire selon
             l'adversaire serait une regle de plus a retenir. */
          const ent = entSienne(ws, m.id);
          if (ent) {
            const r = game.entrainementJouer(ws.addr, m.col != null ? m.col : m.coup, Date.now());
            if (r.prime && r.prime.prime > 0) persistSoon();
            return entRepond(ws, ent.jeu, r.prime);
          }
          const r = game.p4Jouer(ws.addr, m.id, m.col, Date.now());
          if (r.reglement) persistSoon();
          p4Pousse(r.partie, r.reglement);
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'p4Resign') {
        try {
          const ent = entSienne(ws, m.id);
          if (ent) { game.entrainementAbandonner(ws.addr, Date.now()); return entRepond(ws, ent.jeu); }
          const r = game.p4Abandonner(ws.addr, m.id, Date.now());
          persistSoon();
          p4Pousse(r.partie, r.reglement);
          p4DiffuseLobby();
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'p4Lobby') return send(ws, { type: 'p4Lobby', tables: game.p4Lobby() });
      if (m.type === 'p4State') {
        const mienne = game.p4Mienne(ws.addr);
        const id = m.id || (mienne && mienne.id);
        /* Pas de table payante ? On regarde l'entrainement avant de repondre
           « rien ». Sans ca, rafraichir la page pendant une partie contre le
           bot l'efface de l'ecran alors qu'elle tourne toujours, et le joueur
           croit l'avoir perdue. */
        if (!id) {
          const ent = ws.addr ? game.entrainement.mienne(ws.addr) : null;
          if (ent && ent.jeu === 'p4') return entRepond(ws, 'p4');
        }
        return send(ws, { type: 'p4Match', match: id ? game.p4Etat(id, Date.now()) : null });
      }

      // ---- morpion et dames (memes regles d'argent que le Connect 4) ----
      if (m.type === 'duelCreate') {
        try {
          const jeu = duelDemande(m.jeu);
          const partie = game.duelCreer(jeu, ws.addr, m.bet, Date.now());
          persistSoon();
          send(ws, { type: 'duelMatch', match: game.duelEtat(partie.id, Date.now(), ws.addr),
                     balance: game.balanceStr(ws.addr) });
          duelDiffuseLobby(jeu);
          /* Meme annonce illustree que le Connect 4. La cle du duel EST celle
             de l'image — 'mp', 'dm', 'mf', 'dc' — donc un cinquieme jeu
             ajoute a DUELS_OUVERTS est annonce avec sa vignette sans qu'on
             touche a cette ligne. */
          tg.notifyPhoto(imageJeu(jeu),
                    `\u2694\ufe0f <b>${NOM_DUEL[jeu]}</b>\n${escHtml(game._p(ws.addr).name)} is waiting for an opponent\n` +
                    `Stake <b>${fmtAmt(String(partie.mise))} $SWOGE</b> \u00b7 winner takes the pot`);
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'duelJoin') {
        try {
          const { partie } = game.duelRejoindre(ws.addr, m.id, Date.now());
          persistSoon();
          duelPousse(partie);
          duelDiffuseLobby(partie.jeu);
          send(ws, { type: 'balance', balance: game.balanceStr(ws.addr) });
          for (const a of partie.joueurs) if (a) duelPousseInvites(a, partie.jeu);
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'duelRematch') {
        try {
          const partie = game.duelRevanche(ws.addr, m.id, m.bet, Date.now());
          persistSoon();
          send(ws, { type: 'duelMatch', match: game.duelEtat(partie.id, Date.now(), ws.addr),
                     balance: game.balanceStr(ws.addr) });
          duelPousseInvites(partie.reserve, partie.jeu);
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'duelCancel') {
        try {
          const partie = game.duelAnnuler(ws.addr, m.id, Date.now());
          persistSoon();
          send(ws, { type: 'duelMatch', match: game.duelEtat(partie.id, Date.now(), ws.addr),
                     balance: game.balanceStr(ws.addr) });
          if (partie.reserve) duelPousseInvites(partie.reserve, partie.jeu);
          else duelDiffuseLobby(partie.jeu);
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'duelInvites') return duelPousseInvites(ws.addr, duelDemande(m.jeu));
      if (m.type === 'duelPlay') {
        try {
          /* La table d'entrainement passe par le meme message que la table
             payante : la page n'a donc rien a savoir, et il n'y a pas deux
             chemins de coup a garder d'accord. L'aiguillage tient dans
             l'identifiant, qui n'appartient qu'a ce joueur. */
          const ent = entSienne(ws, m.id);
          if (ent) {
            const r = game.entrainementJouer(ws.addr, m.coup, Date.now());
            if (r.prime && r.prime.prime > 0) persistSoon();
            return entRepond(ws, ent.jeu, r.prime);
          }
          const r = game.duelJouer(ws.addr, m.id, m.coup, Date.now());
          if (r.reglement) persistSoon();
          duelPousse(r.partie, r.reglement);
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      /* Parler a la table. Le client envoie un identifiant ; le serveur verifie
         qu'il existe, que la personne est bien assise a cette table, et qu'elle
         n'a pas deja trop parle. Aucun texte ne traverse le reseau. */
      if (m.type === 'duelSay') {
        try {
          const dit = game.duelDire(ws.addr, m.id, m.phrase, Date.now());
          duelDiffusePhrase(dit.partie, dit);
          if (dit.reste <= 3) send(ws, { type: 'duelSayLeft', reste: dit.reste });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'duelResign') {
        try {
          const ent = entSienne(ws, m.id);
          if (ent) { game.entrainementAbandonner(ws.addr, Date.now()); return entRepond(ws, ent.jeu); }
          const r = game.duelAbandonner(ws.addr, m.id, Date.now());
          persistSoon();
          duelPousse(r.partie, r.reglement);
          duelDiffuseLobby(r.partie.jeu);
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'parie') {
        if (!ws.addr) return send(ws, { type: 'error', error: 'connect first' });
        try {
          /* Un bulletin, une ou plusieurs selections. Le simple reste accepte
             tel quel : les pages en service l'envoient encore. */
          const pari = Array.isArray(m.selections)
            ? game.parieCombine(ws.addr, m.selections, m.mise, Date.now())
            : game.parie(ws.addr, m.match, m.choix, m.mise, Date.now());
          persistSoon();
          notifyBetPlaced(ws.addr, pari);
          /* Le ticket part SANS sa reference de marche (lot 2, CLV) :
             ticketPublic retire `clv` des jambes ; le canal, lui, ne lit que
             les champs qu il affiche. */
          send(ws, { type: 'pariPose', pari: game.ticketPublic(pari), balance: game.balanceStr(ws.addr),
                     betBalance: game.betBalanceStr(ws.addr),
                     matchs: avecDirect(game.parisOuverts(Date.now())),
                     mesParis: game.mesParis(ws.addr, 40) });
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
            if (m.type === 'duelsTous') return send(ws, tousDuels());
      if (m.type === 'duelLobby') {
        const jeu = duelDemande(m.jeu);
        return send(ws, { type: 'duelLobby', jeu, tables: game.duelLobby(jeu) });
      }
      if (m.type === 'duelState') {
        const mienne = game.duelMienne(ws.addr);
        const id = m.id || (mienne && mienne.id);
        /* Meme raison qu'au Connect 4 : une partie d'entrainement en cours
           survit a un rafraichissement de page. */
        if (!id) {
          const ent = ws.addr ? game.entrainement.mienne(ws.addr) : null;
          if (ent && ent.jeu !== 'p4') return entRepond(ws, ent.jeu);
        }
        return send(ws, { type: 'duelMatch', match: id ? game.duelEtat(id, Date.now(), ws.addr) : null });
      }

      // ---- le mode entrainement : les memes jeux, contre un bot, gratuits ----
      /*
       * ---- POURQUOI CES REPONSES S'APPELLENT « p4Match » ET « duelMatch » ----
       *
       * Les six pages savent deja peindre une table de duel : le plateau, les
       * deux visages, la pendule, le vainqueur. Leur envoyer un message d'un
       * NOUVEAU type aurait demande d'ecrire, dans chacune des six, un second
       * afficheur a cote du premier — six copies a garder d'accord, sur des
       * pages de trois mega-octets.
       *
       * On renvoie donc l'etat d'entrainement sous le nom que la page attend
       * deja, et elle le dessine sans savoir que l'adversaire est un bot. Ce
       * n'est pas un deguisement : c'est LA MEME CHOSE — le meme moteur de
       * regles, le meme etat, la meme pendule. Seuls la mise (zero) et
       * l'adversaire changent, et l'etat le dit (`entrainement`, `gratuit`,
       * `botJeton`) pour les pages qui voudront l'annoncer.
       *
       * Aucun de ces messages n'appelle persistSoon() : une table
       * d'entrainement ne se sauvegarde pas, et faire ecrire le magasin pour
       * des parties qui ne valent rien userait le disque pour rien.
       */
      if (m.type === 'entrainementStart') {
        if (!ws.addr) return send(ws, { type: 'error', error: 'connect first' });
        try {
          const t = game.entrainementOuvrir(ws.addr, m.jeu, Date.now());
          entRepond(ws, t.jeu);
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'entrainementQuit') {
        const t = ws.addr ? game.entrainement.mienne(ws.addr) : null;
        const jeu = t ? t.jeu : 'p4';
        if (ws.addr) game.entrainementFermer(ws.addr);
        return send(ws, { type: entMsg(jeu), match: null });
      }
      if (m.type === 'entrainementState') {
        if (!ws.addr) return send(ws, { type: 'duelMatch', match: null });
        const t = game.entrainement.mienne(ws.addr);
        return entRepond(ws, t ? t.jeu : 'p4');
      }

      // ---- poker (actions nominatives) ----
      if (m.type === 'pokerJoin') {
        try {
          const id = String(m.table || '');
          const r = poker.join(ws.addr, id, m.buyIn, {
            seat: m.seat != null ? m.seat : -1,
            name: game._p(ws.addr).name,
            avatar: m.avatar,
          });
          ws.pokerTable = id;
          persistSoon();
          send(ws, { type: 'pokerJoined', ...r, balance: game.balanceStr(ws.addr) });
          pokerPush(id);
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'pokerLeave') {
        const at = poker.where(ws.addr);
        poker.leaveTable(ws.addr);
        persistSoon();
        send(ws, { type: 'pokerLeft', balance: game.balanceStr(ws.addr) });
        if (at) pokerPush(at.tableId);
        return;
      }
      if (m.type === 'pokerAct') {
        try {
          const id = poker.act(ws.addr, String(m.action || ''), Number(m.amount) || 0);
          pokerPush(id);
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'pokerSitOut') {
        try {
          poker.sitOut(ws.addr, !!m.out);
          const at = poker.where(ws.addr);
          if (at) pokerPush(at.tableId);
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
      if (m.type === 'pokerRebuy') {
        try {
          const stack = poker.rebuy(ws.addr, m.amount);
          persistSoon();
          send(ws, { type: 'pokerRebought', stack, balance: game.balanceStr(ws.addr) });
          const at = poker.where(ws.addr);
          if (at) pokerPush(at.tableId);
        } catch (e) { send(ws, { type: 'error', error: e.message }); }
        return;
      }
    } catch (e) {
      /* Ce `catch` etait muet : la ReferenceError d'une ligne complete y est
         tombee sans laisser de trace, et seul le joueur a vu « server error ».
         Le type du message et la pile suffisent a retrouver le chemin. */
      console.error('[ws]', m && m.type, (e && e.stack) || e);
      send(ws, { type: 'error', error: 'server error' });
    }
  });

  ws.on('close', () => {
    clients.delete(ws);
    nexusClients.delete(ws);
    if (ws.addr) { realmDe(ws).quitte(ws.addr); realmDernierMouv.delete(ws.addr); }
    realmClients.delete(ws);
    if (ws.addr && byAddr.has(ws.addr)) {
      byAddr.get(ws.addr).delete(ws);
      if (!byAddr.get(ws.addr).size) {
        byAddr.delete(ws.addr);
        diffuseCompte();          // un joueur de moins a l'ecran
        // Plus aucune fenetre ouverte : on met le joueur en pause plutot que de
        // le lever. Il garde sa place et son tapis s'il revient vite ; sinon le
        // minuteur d'inactivite finira par le sortir et lui rendre ses jetons.
        const at = poker.where(ws.addr);
        if (at) { try { poker.sitOut(ws.addr, true); } catch (e) { /* deja parti */ } }
      }
    }
  });
});

// ---- physics loop ----
let last = process.hrtime.bigint();
const stepInterval = setInterval(() => {
  const now = process.hrtime.bigint();
  let dt = Number(now - last) / 1e9; last = now;
  if (dt > 0.1) dt = 0.1; // clamp after a stall
  const { wins } = table.step(dt);
  for (const w of wins) {
    game.win(w.owner, w.value);
    if (w.value > 0) {
      toAddr(w.owner, { type: 'win', value: w.value, balance: game.balanceStr(w.owner) });
      broadcast({ type: 'ticker', name: w.ownerName, value: w.value });
      // le Pusher aussi montre sa table : c'est le seul gain qui n'y passait pas
      if (w.value >= cfg.NOTIFY_WIN_MIN)
        tg.notifyPhoto(imageJeu('pusher'), `🏆 <b>Coin Pusher</b>\n${w.ownerName} just won <b>${w.value} $SWOGE</b> 🐕` + lienJeu('pusher'));
    }
  }
}, Math.round(1000 / cfg.TABLE.stepHz));

// ---- broadcast loop ----
const bcInterval = setInterval(() => {
  broadcast({ type: 'state', ...table.snapshot() });
}, Math.round(1000 / cfg.BROADCAST_HZ));

/* ---- le Nexus : un instantane complet, pas des evenements a tenir a jour
 *
 * Chaque tick porte TOUT le monde present, aux memes clients. Un depart ne
 * demande donc aucun message dedie : le prochain instantane ne contient
 * simplement plus la socket fermee. C'est plus simple qu'un couple
 * entree/sortie a garder synchronise, et l'echelle visee — quelques joueurs
 * a la fois dans un hall — rend le cout d'un instantane complet negligeable. */
/*
 * ==================== LE SOL DU NEXUS ====================
 *
 * Le hall avait des joueurs et rien d'autre : aucun objet ne lui appartenait.
 * On peut desormais y jeter une piece, et elle tombe dans un sac que TOUT LE
 * MONDE peut ramasser — le meme geste, la meme minute et le meme sac que dans
 * le monde de combat, parce que c'est le meme code (voir sacs.js).
 *
 * ---- pourquoi le serveur les tient ----
 *
 * « N'importe qui peut le prendre » est exactement la phrase qu'un client
 * aurait interet a falsifier. Si le hall gardait ses sacs cote page, il
 * suffirait d'envoyer « je ramasse le sac 12 » depuis l'autre bout du Nexus —
 * ou d'en inventer un. Les sacs vivent donc ici, et la distance se verifie
 * ici, sur la position que le serveur a lui-meme enregistree.
 */
const nexusSacs = [];
let nexusSacNo = 1;

/* Ou se tient un joueur du hall, d'apres CE QUE LE SERVEUR A ENREGISTRE et
   non d'apres ce que le message pretend. C'est la seule position qui compte
   pour une verification de distance. */
function ouDansLeNexus(ws) {
  return (ws && ws.nexusEtat) ? { x: ws.nexusEtat.x, y: ws.nexusEtat.y } : null;
}
function socketDuNexus(addr) {
  for (const ws of nexusClients) if (ws.addr === addr) return ws;
  return null;
}

const nexusInterval = setInterval(() => {
  if (!nexusClients.size) return;
  const joueurs = [];
  for (const ws of nexusClients) {
    if (ws.readyState !== 1 || !ws.addr || !ws.nexusEtat) continue;
    const e = ws.nexusEtat;
    const p = game._p(ws.addr);
    /* Le NOM part avec la position : la liste « joueurs a proximite » du
       panneau montre des gens, pas des adresses. Il vient du serveur pour la
       meme raison que le skin — c'est lui qui sait qui est qui, et un nom
       envoye par le client se choisirait tout seul. */
    joueurs.push({ addr: ws.addr, x: Math.round(e.x), y: Math.round(e.y),
                    dir: e.dir, anim: e.anim, skin: p.skinActif || 'andy',
                    /* Le familier qui trotte derriere. Une chaine, comme dans
                       le monde de combat : il n'est pas une entite, il suit —
                       et c'est la page qui le fait suivre. */
                    fam: game.familierActifDe(ws.addr),
                    nom: p.name || null });
  }
  /* ---- LES SACS VIEILLISSENT ICI ----
   * Cent cinquante millisecondes par tour, comme la diffusion : un sac du hall
   * a exactement la meme minute qu'un sac du monde de combat, parce que c'est
   * le meme decompte applique au meme `SAC.duree`. */
  const perdus = sacs.vieillit(nexusSacs, 0.15);
  /* Ce qui part avec un sac expire revient au registre des exemplaires : sans
     ca, jeter une relique dans le hall et l'y laisser la retirerait du monde
     pour toujours. */
  for (const o of perdus) game.rendButin(o.item);
  /* Le poseur s'est ecarte : son sac redevient ramassable, pour lui comme pour
     les autres. */
  sacs.oubliePoseurs(nexusSacs, (a) => ouDansLeNexus(socketDuNexus(a)));

  /* ---- COMBIEN SONT DERRIERE CHAQUE PORTE ----
   *
   * Deux cartes, trente-neuf joueurs : le vrai risque n'est pas qu'on choisisse
   * mal, c'est qu'on entre dans une carte vide. Une porte qui annonce « 4
   * inside » regle ca mieux qu'un horaire — on y va parce qu'il y a quelqu'un,
   * pas parce que c'est l'heure.
   *
   * On compte les joueurs PRESENTS dans la simulation, pas ceux qui sont
   * partis en donjon depuis la-bas : le chiffre repond a « est-ce que je vais
   * croiser quelqu'un », et quelqu'un qui est sous terre, on ne le croise
   * pas. */
  const portes = {};
  for (const [cle, R] of MONDES) portes[cle] = R.joueurs.size;
  const s = JSON.stringify({ type: 'nexusEtat', joueurs, portes,
                             sacs: nexusSacs.map(sacs.vue) });
  for (const ws of nexusClients) if (ws.readyState === 1) ws.send(s);
}, 150);
if (nexusInterval.unref) nexusInterval.unref();

/* ---------------------------------------------- LA BOUCLE DU MONDE
 *
 * Dix fois par seconde : on avance les monstres et les projectiles, on
 * applique les CONSEQUENCES, puis on envoie a chacun ce qu'il voit.
 *
 * `realm.pas()` ne touche a rien qui compte — il RETOURNE des evenements.
 * C'est ici qu'on credite de l'XP et qu'on fait mourir un personnage, parce
 * que seul ce fichier a le droit d'appeler game.js. La simulation reste ainsi
 * testable sans solde ni fichier d'etat.
 *
 * La boucle tourne meme sans personne : les monstres continuent de vivre, et
 * on entre dans un endroit qui existait avant nous.
 */

/* ==================== RAMASSER UNE PLACE ====================
 *
 * Un seul chemin, appele de DEUX endroits : le geste du joueur — un
 * double-clic, un glissement, un appui — et le ramassage automatique quand il
 * marche sur un sac. Deux copies de ce code auraient fini par diverger, et la
 * divergence se serait vue la ou personne ne regarde : le plafond d'une potion
 * respecte d'un cote et pas de l'autre, c'est-a-dire une potion bue pour rien.
 *
 * `muet` : le ramassage automatique ne renvoie rien quand il n'y a rien a
 * prendre. Dix fois par seconde et par joueur, un « rien » serait dix messages
 * par seconde pour dire qu'il ne se passe rien.
 *
 * Rend 'pris', 'refuse' ou 'rien' — c'est ce que la boucle automatique lit
 * pour savoir s'il faut passer a la place suivante ou s'arreter.
 */
/* ---- LA FICHE DE COMBAT ----
 *
 * Ce que le monde a besoin de savoir d'un personnage. Ecrite une fois :
 * l'entree dans le monde et le changement d'arme la fabriquaient chacun de
 * leur cote, et deux facons de la construire, c'est un jour ou l'une des deux
 * oublie les degats.
 *
 * Elle vivait en fermeture dans le gestionnaire de messages. `rhabille` en a
 * besoin, et `rhabille` sert maintenant aussi au ramassage automatique — qui
 * boit les fioles, donc change les stats de combat.
 */
function ficheDeCombat(addr, skin) {
  const q = game._p(addr);
  const etat = game.personnageEtat(addr, skin);
  if (!etat) return null;
  const arme = etat.equipArme;
  return {
    skin, nom: q.name || null,
    stats: etat.stats,
    famille: (arme && arme.famille) || 'poing',
    degats: (arme && arme.degats) || monde.DEGATS_POING,
    /* Le POUVOIR vient du fruit, et le fruit est deja dans la fiche. On envoie
       sa stat principale plutot que le pouvoir lui-meme : la regle « quelle
       stat donne quel pouvoir » appartient a monde.js, et la dupliquer ici la
       ferait deriver. */
    statFruit: (etat.equipFruit && etat.equipFruit.stat) || null,
    /* ---- LES PASSIFS PORTES, ADDITIONNES ----
     * L'armure et la bague en donnent chacune un. Deux du MEME genre
     * s'ajoutent — porter une armure et une bague qui brulent toutes les deux
     * doit bruler plus, sinon la seconde ne sert a rien et le joueur cherche
     * pourquoi.
     * On envoie les VALEURS, pas les objets : la simulation n'a pas a savoir
     * ce qu'est une bague, et lui faire relire le catalogue a chaque coup
     * porte serait lui donner un travail qui n'est pas le sien. */
    passifs: [etat.equipArmure, etat.equipBague].reduce((acc, e) => {
      const p = e && e.passif;
      if (!p) return acc;
      acc[p.cle] = (acc[p.cle] || 0) + p.valeur;
      if (p.duree) acc[p.cle + 'Duree'] = p.duree;
      return acc;
    }, {}),
    /* Le familier ACTIF, et pas la liste : la simulation n'a besoin que de
       savoir lequel trotte derriere, et envoyer les six a chaque entree
       reviendrait a decrire une collection a des gens qui regardent un
       chien. */
    fam: game.familierActifDe(addr),
    /* Et son NIVEAU : c'est lui qui decide de ce que son pouvoir vaut. La
       simulation ne le calcule pas — un compte, une progression, un chiffre,
       et il arrive avec le reste de la fiche. */
    famNiv: game.niveauFamilierDe(addr),
  };
}

/* ---- ON SE RHABILLE SANS SORTIR ----
 *
 * Changer d'equipement — ou boire une fiole — ne changeait rien pour le
 * serveur : il continuait de tirer avec l'arme d'avant pendant que la page
 * dessinait celle d'apres. On voyait les deux.
 *
 * La fonction vivait DANS le gestionnaire de messages, en fermeture. Le
 * ramassage automatique en a besoin lui aussi depuis qu'il boit les fioles, et
 * une deuxieme copie aurait fini par ne plus rehabiller la meme chose.
 */
function rhabille(addr) {
  const w = [...realmClients].find((x) => x.addr === addr);
  const skin = w && w.realmSkin;
  if (!skin) return;
  const f = ficheDeCombat(addr, skin);
  /* SA simulation : un joueur qui s'equipe au fond d'un donjon doit voir son
     arme changer la, pas dans le monde ouvert qu'il a quitte. */
  if (f) realmDe(w).rehabille(addr, f);
}

function ramassePlace(ws, id, place, muet) {
  const skin = ws.realmSkin;
  const plafondPotion = (cle) => {
    const l = game.potionsPour(ws.addr).filter((x) => x.cle === cle)[0];
    return l ? l.quantite < l.max : false;
  };
  /* On REFUSE avant de prendre : une potion d'attaque prise a son plafond
     serait bue pour rien et la place serait videe. Refusee, elle reste dans le
     sac, qui finit sa minute. */
  const r = realmDe(ws).ramasse(ws.addr, null, (o) => {
    /* Une FIOLE DE STAT ne se boit plus en la ramassant : elle prend une place
       du sac, comme une piece. On refusait au PLAFOND, et la fiole restait
       alors par terre jusqu'a la fin de sa minute — une potion trouvee dans la
       lave se perdait parce qu'on avait deja bu six defenses. Maintenant on la
       garde, on la range au coffre, et on la boit avec le personnage suivant. */
    if (o.stat) {
      /* ---- EN AUTOMATIQUE, ON LA BOIT SI ON PEUT ----
       * Marcher sur une fiole qu'on peut encore boire remplissait une place du
       * sac pour un gain qu'on avait sous la main : il fallait ensuite ouvrir
       * le sac et taper dessus. La ranger n'a de sens que si on ne PEUT PAS la
       * boire — au plafond de cette stat — et c'est justement le cas ou elle
       * doit etre gardee pour le personnage suivant.
       * Bue, elle ne prend aucune place : le sac plein ne la refuse donc plus.
       * C'est ce qui evite qu'une fiole reste par terre a cause de huit epees
       * communes ramassees toutes seules. */
      if (muet && skin && game.supRestant(ws.addr, skin, o.stat) > 0) return true;
      return game.sacRempli(ws.addr) < 8 ? true : 'sac-plein';
    }
    /* ---- UN OEUF SE RAMASSE TOUJOURS, S'IL RESTE UNE PLACE ----
     * Il ne se boit pas, il ne s'equipe pas, il ne se vend pas : il n'y a
     * qu'une chose a en faire, et c'est le rapporter. La seule question est
     * donc la place — et a une chance sur cinq mille, un sac plein qui laisse
     * un oeuf par terre est le pire moment du jeu. Il passe AVANT la potion
     * dans ce test : c'est le plus rare qui doit decider en premier. */
    if (o.oeuf) return game.sacRempli(ws.addr) < 8 ? true : 'sac-plein';
    if (o.potion) return plafondPotion(o.potion) ? true : 'plein';
    /* Un OBJET prend une place du sac : on refuse avant de le sortir du sac au
       sol, sinon il disparaitrait des deux cotes a la fois. */
    if (o.item) return game.sacRempli(ws.addr) < 8 ? true : 'sac-plein';
    return true;
  }, id, place);
  if (!r) { if (!muet) send(ws, { type: 'realmRamasse', rien: true }); return 'rien'; }
  if (r.refuse) {
    if (!muet) {
      send(ws, { type: 'realmRamasse', refus: r.raison,
                 sac: r.sac, stat: r.stat, potion: r.potion });
    }
    return 'refuse';
  }
  try {
    if (r.stat) {
      /* Le MEME test qu'a l'acceptation, sur le meme etat : entre les deux il
         ne s'est rien passe — c'est le meme tour de boucle. */
      const buvable = muet && skin && game.supRestant(ws.addr, skin, r.stat) > 0;
      if (buvable) {
        const bu = game.boitStat(ws.addr, skin, r.stat);
        persistSoon();
        rhabille(ws.addr);
        send(ws, { type: 'realmRamasse', sac: r.sac, stat: r.stat, vide: r.vide,
                   auto: true, bue: 1, ...bu,
                   etat: game.personnageEtat(ws.addr, skin),
                   sacJoueur: game.sacPour(ws.addr),
                   fioles: game.fiolesPour(ws.addr) });
        return 'pris';
      }
      const b = game.prendFiole(ws.addr, r.stat);
      persistSoon();
      /* Le sac complet repart : la fiole vient d'y prendre une place, et la
         grille doit la montrer sans un aller-retour de plus. */
      send(ws, { type: 'realmRamasse', sac: r.sac, stat: r.stat, vide: r.vide,
                 auto: !!muet, ...b, sacJoueur: game.sacPour(ws.addr),
                 fioles: game.fiolesPour(ws.addr) });
      return 'pris';
    }
    if (r.oeuf) {
      const b = game.prendOeuf(ws.addr, r.oeuf);
      persistSoon();
      /* Une trouvaille pareille ne passe pas dans la file des ramassages
         ordinaires : `oeuf` sur le message, et la page l'annonce. */
      send(ws, { type: 'realmRamasse', sac: r.sac, oeuf: r.oeuf, vide: r.vide,
                 auto: !!muet, ...b, sacJoueur: game.sacPour(ws.addr) });
      return 'pris';
    }
    if (r.potion) {
      const b = game.donnePotion(ws.addr, r.potion);
      persistSoon();
      /* La pile complete voyage AVEC la reponse, comme sur `potionBue` :
         c'est le meme besoin, et un second type de message pour la meme chose
         se serait desynchronise. */
      send(ws, { type: 'realmRamasse', sac: r.sac, potion: r.potion,
                 vide: r.vide, auto: !!muet, ...b,
                 potions: game.potionsPour(ws.addr) });
      return 'pris';
    }
    if (r.item) {
      const b = game.prendDuSol(ws.addr, r.item);
      persistSoon();
      /* Le sac complet repart avec la reponse : la grille de gauche doit
         montrer l'objet a la place ou il vient d'arriver, sans un aller-retour
         de plus. */
      send(ws, { type: 'realmRamasse', sac: r.sac, vide: r.vide, auto: !!muet, ...b,
                 sacJoueur: game.sacPour(ws.addr) });
      return 'pris';
    }
    send(ws, { type: 'realmRamasse', sac: r.sac, vide: r.vide, auto: !!muet });
    return 'pris';
  } catch (e) {
    if (!muet) send(ws, { type: 'realmRamasse', refus: e.message, sac: r.sac });
    return 'refuse';
  }
}

/* ==================== ET LE RAMASSAGE AUTOMATIQUE ====================
 *
 * Marcher sur un sac le vide. C'est le geste qu'on faisait le plus souvent, et
 * c'etait le plus penible : ouvrir une grille, viser une case, double-cliquer,
 * recommencer — pendant qu'un colosse arrive.
 *
 * Ce qui ne rentre pas RESTE. Un sac plein, une potion au plafond : la piece
 * ne disparait pas, elle attend la fin de sa minute, et le joueur peut faire de
 * la place et repasser. C'est la seule regle qui compte ici — un ramassage
 * automatique qui DETRUIT ce qu'il ne peut pas prendre serait pire que pas de
 * ramassage du tout.
 *
 * On avance de place en place plutot que de toujours prendre la premiere :
 * prendre decale la liste, donc la premiere place change toute seule ; refuser
 * ne la decale pas, et reessayer la meme place tournerait en rond pour
 * toujours.
 */
/* ---- CE QU'ON PREND EN PREMIER QUAND ON NE PEUT PAS TOUT PRENDRE ----
 *
 * On avancait de la place 0 vers la place 7, dans l'ordre ou le sac les avait
 * rangees. C'est l'ordre du HASARD, et il coute cher au moment ou il compte :
 * une place libre, un sac contenant trois pieces communes et une fiole de
 * stat, et l'on emportait la piece commune parce qu'elle etait en tete de
 * liste. La chose la plus rare du jeu — une sur cinquante morts — restait par
 * terre et finissait sa minute.
 *
 * Le rang est celui de ce que ca vaut, pas de ce que ca pese :
 *   la FIOLE DE STAT d'abord, parce qu'elle est permanente et qu'elle ne
 *   revient pas ; l'EQUIPEMENT ensuite, du plus rare au plus commun ; le SOIN
 *   en dernier, parce que c'est du consommable et qu'on en recroise toutes les
 *   six morts.
 *
 * On ne tranche PAS a la place du joueur pour autant : la grille reste
 * ouverte, et il prend a la main ce qu'il veut dans l'ordre qu'il veut. Ceci
 * ne decide que du geste automatique, celui qu'on fait sans regarder.
 */
const RANG_BUTIN = { relique: 0, mythique: 1, legendaire: 2, epique: 3, rare: 4, commun: 5 };
function valeurDeLaPlace(o) {
  if (!o) return 99;
  if (o.stat) return -1;                       // la fiole avant tout
  if (o.item) {
    const r = RANG_BUTIN[o.rarete];
    return r === undefined ? 6 : r;
  }
  return 10;                                   // le soin, en dernier
}

function ramassageAuto(ws) {
  if (!ws.addr || !realmClients.has(ws)) return;
  const sous = realmDe(ws).sacSousLesPieds(ws.addr);
  /* Plus de sac sous les pieds : on oublie ce qu'on avait deja annonce, pour
     que repasser dessus le redise. */
  if (!sous) { ws.sacRefuse = null; return; }
  /* Ce qu'on vient de poser soi-meme attend qu'on s'ecarte : sinon jeter une
     piece la reprendrait dans le meme dixieme de seconde, et il deviendrait
     impossible de rien laisser par terre sans courir en meme temps. */
  if (sous.pose && sous.pose === ws.addr) return;
  /* L'ordre de PASSAGE, du plus precieux au reste. On travaille sur les
     numeros de place, jamais sur une copie du contenu : prendre decale la
     liste, et une copie se serait mise a designer autre chose des le premier
     objet pris. */
  let refuse = 0, refuseFiole = false, tours = 0;
  const fait = new Set();
  while (tours < monde.SAC.cases * 3) {
    tours++;
    const c = sous.contenu || [];
    /* La meilleure place ENCORE LA et pas deja refusee. On relit le contenu a
       chaque tour, pour la meme raison. */
    let choix = -1, mieux = 1e9;
    for (let i = 0; i < c.length; i++) {
      if (fait.has(i)) continue;
      const v = valeurDeLaPlace(c[i]);
      if (v < mieux) { mieux = v; choix = i; }
    }
    if (choix < 0) break;                    // tout a ete tente
    const cible = c[choix];
    const r = ramassePlace(ws, null, choix, true);
    if (r === 'rien') { ws.sacRefuse = null; return; }
    if (r === 'refuse') {
      /* Refusee : on ne la retentera pas ce tour-ci, et les places n'ont pas
         bouge — un refus ne retire rien. */
      fait.add(choix);
      refuse++;
      if (cible && cible.stat) refuseFiole = true;
    } else {
      /* Prise : la liste s'est decalee, et les numeros qu'on avait notes ne
         designent plus la meme chose. On repart de zero — au plus vingt-quatre
         tours, et le sac n'a que huit places. */
      fait.clear();
    }
  }
  /* ---- UN REFUS MUET EST PIRE QU'UN REFUS ----
   *
   * C'est le defaut qu'on nous a rapporte, et il n'en avait pas l'air : « je
   * n'arrive pas a ramasser les potions de stat ». Le sac etait plein — huit
   * places prises par de l equipement commun ramasse tout seul — et marcher
   * sur une fiole ne faisait RIEN. Pas de refus, pas de son, pas un mot. Le
   * geste par defaut du jeu echouait en silence sur la chose la plus rare
   * qu'il produise.
   *
   * UNE fois par sac, pas une fois par image : `ramassageAuto` tourne dix fois
   * par seconde, et dix « BAG FULL » par seconde ne se lisent plus — c'est
   * exactement pour ca que le message avait ete retire au depart. On retient
   * donc le sac deja annonce, et l'on oublie des qu'on s'en ecarte. */
  if (refuse && ws.sacRefuse !== sous.id) {
    ws.sacRefuse = sous.id;
    send(ws, { type: 'realmRamasse', refus: 'sac-plein', auto: true,
               sac: sous.sac,
               /* CE QU'ON LAISSE : la page ne dit pas la meme chose pour une
                  fiole que pour une piece commune, et c'est la fiole qui
                  merite qu'on s'arrete. */
               stat: refuseFiole ? 1 : 0 });
  }
}

let realmHorloge = Date.now();
const realmInterval = setInterval(() => {
  const t = Date.now();
  const dt = Math.min(0.5, (t - realmHorloge) / 1000);
  realmHorloge = t;
  /* ---- TOUS LES MONDES AVANCENT DU MEME PAS ----
   * Le monde ouvert d'abord, les donjons ensuite. Un donjon oublie ici serait
   * un donjon ou les creatures restent immobiles pendant qu'on tire dessus —
   * la panne la plus difficile a diagnostiquer qui soit, parce que tout le
   * reste y marcherait. */
  const evs = [];
  for (const R of tousLesMondes()) {
    try { evs.push([R, R.pas(dt)]); }
    catch (e) { console.error('[realm]', e && e.message); }
  }
  for (const [R, ev] of evs) {
    try { traiteEvenements(R, ev); }
    catch (e) { console.error('[realm ev]', e && e.message); }
  }

  /* Un donjon que le dernier joueur vient de quitter s'efface ICI, apres que
     tous les mondes ont fini leur pas : retirer une entree de la liste qu'on
     est en train de parcourir est la facon la plus courante de sauter la
     suivante. */
  fermeLesDonjonsVides();

  /* Chacun recoit SA vue, depuis SON monde : on ne diffuse pas un instantane
     commun comme le Nexus le fait. Quarante monstres a dix images par seconde
     pour chaque client, dont trente-cinq hors de son ecran, serait du trafic
     pur — et le monde fait quatre fois la taille du hall. */
  for (const ws of realmClients) {
    if (ws.readyState !== 1 || !ws.addr) continue;
    const vue = realmDe(ws).etatPour(ws.addr, 1400);
    if (!vue) continue;
    /* ---- QUI EST UN COEQUIPIER ----
     * Le drapeau est pose ICI et pas dans `realm.js` : la simulation ne
     * connait aucun compte, et lui apprendre les listes d'amis pour teindre un
     * carre en vert reviendrait a lui faire lire la table des joueurs a chaque
     * image. Le serveur, lui, connait les deux — c'est sa place.
     *
     * Il est calcule PAR SPECTATEUR : « ami » n'est pas une propriete de la
     * personne, c'est une relation. Le meme joueur est vert pour l'un et gris
     * pour l'autre dans le meme instantane. */
    if (vue.joueurs && vue.joueurs.length) {
      vue.joueurs = vue.joueurs.map((o) => (game.sontAmis(ws.addr, o.a)
        ? { ...o, ami: 1 } : o));
    }
    ws.send(JSON.stringify({ type: 'realmEtat', ...vue }));
  }
}, 100);
if (realmInterval.unref) realmInterval.unref();

/* Ce qu'un pas de simulation a produit, distribue a qui de droit. `R` est le
   monde d'ou viennent ces evenements : sans lui, un mort dans un donjon serait
   retire du monde ouvert — ou il n'est pas — et resterait dans le donjon avec
   zero point de vie, a mourir en boucle. */
function traiteEvenements(R, ev) {
  /* Les sacs qui ont fini leur minute sans etre ramasses rendent leur piece
     au registre : sans ca, quatre reliques tombees dans un coin desert
     videraient le plafond pour toujours, sans qu'un seul joueur n'en ait vu
     une. */
  for (const x of (ev.expires || [])) game.rendButin(x.item);

  /* ---- MARCHER SUR UN SAC LE VIDE ----
   * Apres le pas, pas avant : les sacs qui viennent de tomber sont dans la
   * liste, et un joueur qui achevait un monstre en lui marchant dessus ramasse
   * dans le meme souffle. */
  for (const w of realmClients) {
    if (realmDe(w) !== R) continue;
    try { ramassageAuto(w); } catch (e) { console.error('[ramassage]', e && e.message); }
  }

  /* ---- CE QU'ON A TUE DEVIENT DE L'XP ----
     Le client n'a rien annonce : il a demande a tirer, le serveur a constate
     la mort du monstre. C'est toute la difference entre un jeu ou l'on peut
     se donner des niveaux et un jeu ou l'on ne peut pas. */
  for (const k of ev.kills) {
    const ws = [...realmClients].find((c) => c.addr === k.addr);
    if (!ws) continue;
    try {
      const r = game.gagneXpCombat(k.addr, ws.realmSkin, k.xp);
      if (r) {
        send(ws, { type: 'realmKill', espece: k.espece, xp: k.xp,
                   total: r.total, niveau: r.niveau, monte: r.monte });
        if (r.monte) persistSoon();
      }
    } catch (e) { console.error('[realm xp]', e && e.message); }
  }

  /* ---- UNE PORTE VIENT DE S'OUVRIR ----
   * Elle part deja avec l'etat, donc la page la DESSINERAIT sans ce message.
   * Il sert a autre chose : une porte qui apparait a cent quatre-vingt-dix
   * unites derriere une creature qu'on regardait mourir, au milieu des eclats
   * et des chiffres de degats, se rate. On la manque, on s'en va, et le donjon
   * qu'on vient de meriter se referme tout seul trois minutes plus tard sans
   * qu'on ait su qu'il existait.
   * Le message ne dit rien de plus que ce que l'etat porte — il dit seulement
   * QUAND, et c'est tout ce qui manquait. */
  for (const p of (ev.portails || [])) {
    const ws = p.addr ? [...realmClients].find((c) => c.addr === p.addr) : null;
    if (ws && ws.readyState === 1) {
      send(ws, { type: 'realmPortail', id: p.id, donjon: p.donjon || null,
                 retour: p.retour ? 1 : 0, espece: p.espece, x: p.x, y: p.y });
    }
    /* ---- ET TOUT LE MONDE APPREND QU'ELLE S'EST OUVERTE ----
     *
     * Le probleme que ca repare n'est pas un defaut de code : c'est que le
     * donjon etait INTROUVABLE. Optimus vit dans la lave avec un poids de
     * 0,12 — la creature la plus rare de l'anneau le plus dur. On pouvait
     * jouer cent heures sans jamais en croiser un, et l'on avait donc bati
     * trois salles, un boss et huit reliques derriere une porte que presque
     * personne ne verrait s'ouvrir.
     *
     * La porte dure `PORTAIL.duree` (40 s depuis qu'elle fait partie de la
     * recompense, monde.js) et N'APPARTIENT A PERSONNE : c'est ecrit
     * dans la route qui la franchit, et c'est fait pour qu'on s'y retrouve a
     * plusieurs. Il ne manquait que le signal. Une porte annoncee transforme
     * un evenement solitaire en course, et rend la mecanique lisible : on
     * comprend ce qu'est un portail en voyant les autres y courir.
     *
     * A TOUT LE MONDE DANS LE MONDE OUVERT, y compris celui qui l'a ouverte —
     * il recoit alors deux messages, et c'est voulu : le sien lui dit
     * « derriere toi », celui-la lui dit « les autres arrivent ».
     * PAS a ceux qui sont deja dans un donjon : une porte qu'on ne peut pas
     * atteindre depuis l'endroit ou l'on est n'est pas une nouvelle, c'est
     * une distraction pendant un combat. */
    if (!p.donjon) continue;
    const nom = p.addr ? (game._p(p.addr).name || null) : null;
    /* Dans LE MEME monde, pas « hors donjon » : `versLeMonde` porte cette
       regle une fois pour toutes. La comparaison etait faite ici, a la main,
       avec `realm` — et une porte ouverte dans le monde vert s'annoncait alors
       a ceux du monde rouge, qui couraient vers un endroit ou il n'y a rien.
       `mien` depend du lecteur : c'est pour ce message-la que l'entonnoir
       accepte une fonction. */
    versLeMonde(R, (c) => ({ type: 'realmPortailOuvert', id: p.id, donjon: p.donjon,
                             x: p.x, y: p.y, nom, duree: monde.PORTAIL.duree,
                             mien: c.addr === p.addr }));
    annoncePortail(p, nom);
  }

  /* ---- ET CE QUI NOUS TUE COUTE TOUT ----
     `meurt` detruit l'equipement porte, vide le sac, remet le personnage a
     zero et encaisse la fame. On sort le joueur du monde APRES : le laisser
     dedans avec zero point de vie le ferait mourir en boucle. */
  for (const mort of ev.morts) {
    const ws = [...realmClients].find((c) => c.addr === mort.addr);
    /* ---- TOMBER DANS LA CARTE ROUGE N'EST PAS MOURIR ----
     *
     * Ce qui vous tue la-bas est QUELQU'UN. Un equipement achete en $SWOGE
     * qui change de main sur l'issue d'un affrontement est une mise, pas une
     * regle de jeu — et a trente-neuf joueurs, trois bons possederaient
     * toutes les reliques en deux semaines, apres quoi la carte se viderait.
     *
     * On lache donc LE SAC, sur place, avant de quitter le monde : ce qu'on a
     * ramasse pendant la sortie, qui ne coutait rien ce matin. Le vainqueur
     * peut venir le prendre — c'est tout l'interet — et le vaincu rentre au
     * Nexus entier, avec son niveau et son equipement.
     *
     * L'ORDRE COMPTE. Le sac se pose pendant que le mort est encore dans la
     * simulation, sinon `depose` n'a plus de position a laquelle le poser. */
    if (mort.pvp) {
      try {
        const tombe = game.videLeSac(mort.addr, monde.SAC.cases);
        for (const piece of tombe) R.depose(mort.addr, piece, ev);
      } catch (e) { console.error('[pvp sac]', e && e.message); }
      R.quitte(mort.addr);
      if (ws) { ws.donjon = null; ws.monde = null; }
      realmDernierMouv.delete(mort.addr);
      if (ws) realmClients.delete(ws);
      persistSoon();
      if (ws && ws.readyState === 1) {
        send(ws, { type: 'realmMort', par: mort.par, pvp: 1, perdus: [],
                   sacJoueur: game.sacPour(mort.addr) });
      }
      continue;
    }
    R.quitte(mort.addr);
    /* Mourir dans un donjon en fait sortir : sans cette remise a zero, la
       socket resterait attachee a une simulation qu'elle a quittee, et
       `realmDe` lui rendrait un monde ou elle n'existe plus. */
    if (ws) { ws.donjon = null; ws.monde = null; }
    realmDernierMouv.delete(mort.addr);
    if (ws) realmClients.delete(ws);
    try {
      const r = game.meurt(mort.addr, ws ? ws.realmSkin : null);
      persistSoon();
      if (ws && ws.readyState === 1) {
        send(ws, { type: 'realmMort', par: mort.par, ...r });
        /* La fiche repart avec : l'equipement vient d'etre detruit et le
           niveau remis a zero. Sans ce renvoi, le panneau continuerait
           d'afficher des objets que le joueur ne possede plus. */
        send(ws, { type: 'skins', ...game.skinsEtat(ws.addr) });
      }
    } catch (e) { console.error('[realm mort]', e && e.message); }
  }

  /* ---- LES COUPS PORTES ----
     On les annonce au TIREUR seul : c'est son coup, et diffuser chaque
     touche a tout le monde ferait un vacarme sans rapport avec ce que
     chacun fait. */
  for (const t of ev.touches) {
    const ws = [...realmClients].find((c) => c.addr === t.addr);
    if (ws && ws.readyState === 1) {
      /* Le POINT du coup part avec : sans lui, la page sait qu'elle a touche
         mais pas OU, et ne peut poser aucun eclat. C'est ce qui faisait que
         le geste le plus frequent du jeu — tirer sur un monstre — ne
         produisait rien a l'ecran, seulement un son. */
      send(ws, { type: 'realmTouche', espece: t.espece, perte: t.perte, pv: t.pv,
                 /* QUI a frappe. `_familierAgit` pousse la morsure du compagnon
                    dans `ev.touches` comme nos propres tirs — c'est voulu, un
                    seul chemin d'affichage — et il la marque `familier`. Sans
                    ce champ sur le fil, la page ne peut pas distinguer les
                    deux : elle peindrait le chiffre du chien de la couleur des
                    notres, ou pire, deux fois. */
                 familier: t.familier || undefined,
                 x: Math.round(t.x), y: Math.round(t.y) });
    }
  }

  /* ---- CE QUE LE FAMILIER VIENT DE FAIRE ----
   * A SON MAITRE seul, comme les coups portes : c'est son compagnon, et
   * diffuser chaque morsure de chaque chien a trente-neuf personnes ferait un
   * vacarme sans rapport avec ce que chacun fait. La consequence — le monstre
   * qui perd des points de vie, celui qui gele — part de toute facon dans
   * l'instantane, que tout le monde recoit. */
  if (ev.fam && ev.fam.length) {
    for (const f of ev.fam) {
      const ws = [...realmClients].find((c) => c.addr === f.addr);
      if (ws && ws.readyState === 1) {
        /* `zone` est DERIVE du monde, pas recopie dans la page. La page doit
           savoir qu'un geste frappe large — elle ne fait alors pas bondir le
           compagnon vers une cible, puisqu'il n'y en a pas — et une seconde
           liste de pouvoirs de zone cote navigateur aurait fini par ne plus
           etre la meme que celle du serveur. */
        send(ws, { type: 'realmFam', ...f, addr: undefined,
                   zone: monde.POUVOIRS_ZONE.has(f.quoi) ? 1 : undefined,
                   /* `soutien` est derive de la meme facon, et pour la meme
                      raison. La page en a besoin pour une decision qu'elle ne
                      peut pas prendre autrement : un soutien se peint SUR le
                      joueur et suit ses pas pendant toute sa duree, alors
                      qu'une zone se pose au sol et y reste. */
                   soutien: monde.POUVOIRS_SOUTIEN.has(f.quoi) ? 1 : undefined });
      }
    }
  }

  /* ---- LE BOSS EN APPELLE D'AUTRES, ET ON L'ENTEND ----
   * A tous ceux du MEME monde : ce n'est pas un coup porte a quelqu'un, c'est
   * un evenement de la salle. Des creatures qui apparaissent sans un mot se
   * lisent comme un serveur qui a lache — et dans une salle de boss ou l'on
   * regarde le boss, celles qui naissent dans le dos ne se voient pas. */
  if (ev.appels && ev.appels.length) {
    for (const a of ev.appels) {
      versLeMonde(R, { type: 'realmAppel', x: a.x, y: a.y, espece: a.espece,
                       combien: a.combien, par: a.par });
    }
  }

  if (ev.degats.length) {
    for (const d of ev.degats) {
      const ws = [...realmClients].find((c) => c.addr === d.addr);
      if (ws && ws.readyState === 1) {
        /* `paralyse` part avec le coup : c'est le seul moment ou la page
           apprend qu'elle vient de perdre le deplacement, et perdre le
           controle sans un mot se lit comme une panne. */
        send(ws, { type: 'realmCoup', perte: d.perte, pv: d.pv, par: d.par,
                   /* `quoi` dit si c'est une morsure, un projectile ou la
                      brulure : la page ne joue pas le meme son pour les
                      trois, et une brulure qui grognerait comme une morsure
                      donnerait l'impression d'etre mordu par du vide. */
                   quoi: d.quoi || 'contact',
                   effet: d.effet || null, duree: d.duree || 0,
                   /* Le mana vole part avec le coup : la page doit pouvoir le
                      dire au moment ou ca arrive, pas laisser la barre baisser
                      sans explication. */
                   mp: d.mp || 0,
                   paralyse: d.paralyse || 0 });
      }
    }
  }

  /* ---- LA PROJECTION ----
   * Un message A PART, et pas un champ de plus sur le coup. Le choc est un
   * DEPLACEMENT decide par le serveur ; la page doit s'y ranger meme quand il
   * ne s'accompagne d'aucun degat — ce qui arrivera le jour ou une zone
   * repoussera sans blesser, ou ou l'egide annulera les degats sans annuler
   * la bourrade. L'accrocher au coup l'aurait fait taire ces jours-la, sans
   * rien dire. */
  if (ev.pousse && ev.pousse.length) {
    for (const p of ev.pousse) {
      const ws = [...realmClients].find((c) => c.addr === p.addr);
      if (ws && ws.readyState === 1) {
        send(ws, { type: 'realmPousse', x: p.x, y: p.y, duree: p.duree });
      }
    }
  }

  /* La carte se repeuple doucement, jamais sous le nez de quelqu'un. Un donjon,
     lui, refuse tout seul : `repeuple` rend zero des qu'il a un plan. C'est ce
     qui fait qu'on le VIDE, au lieu d'y camper. */
  if (realmClients.size) R.repeuple(900);
}

// ---- poker : minuteurs de decision + main suivante + diffusion ----
// Une seconde suffit : le minuteur d'action est d'une minute, et l'echeance
// exacte est envoyee au client, qui affiche le decompte lui-meme.
const pokerInterval = setInterval(() => {
  try { poker.tick(Date.now()); pokerPushAll(); }
  catch (e) { console.warn('[poker]', e && e.message); }
}, 1000);

/* ---- crash : la manche partagee ----
 * 100 ms suffisent, et ce n'est PAS un compromis sur l'equite : un retrait
 * automatique est paye au multiplicateur de sa cible, pas a celui du tick qui
 * le remarque. La cadence ne joue que sur le delai d'affichage. La courbe, elle,
 * n'est jamais diffusee : le navigateur la calcule depuis l'heure de depart. */
/* Les echeances du Connect 4 : le coup, et la table qui n'a jamais trouve
   preneur. Une seconde suffit — l'echeance exacte est envoyee au navigateur,
   qui affiche le decompte lui-meme. */
/* La pendule des tables d'entrainement. Elle vit a cote de celle des duels
   plutot que dedans : les duels sauvegardent et diffusent au salon, une table
   d'entrainement ne fait ni l'un ni l'autre, et les melanger ferait ecrire le
   magasin pour des parties qui ne valent rien. */
const entrainementInterval = setInterval(() => {
  try {
    for (const f of game.entrainementTick(Date.now())) {
      const o = { type: entMsg(f.partie.jeu),
                  match: game.entrainementEtat(f.addr, Date.now()) };
      if (f.prime) { o.prime = f.prime; o.balance = game.balanceStr(f.addr); }
      toAddr(f.addr, o);
    }
  } catch (e) { console.error('entrainement tick', e && e.message); }
}, 1000);
if (entrainementInterval.unref) entrainementInterval.unref();

const p4Interval = setInterval(() => {
  try {
    const evs = game.p4Tick(Date.now());
    if (!evs.length) return;
    persistSoon();
    const jeux = new Set();
    for (const e of evs) {
      const jeu = e.partie.jeu || 'p4';
      jeux.add(jeu);
      if (jeu === 'p4') p4Pousse(e.partie, e.reglement || null);
      else duelPousse(e.partie, e.reglement || null);
      if (e.type === 'p4Expire') {
        for (const a of e.partie.joueurs)
          if (a) toAddr(a, { type: jeu === 'p4' ? 'p4Expire' : 'duelExpire',
                             id: e.partie.id, balance: game.balanceStr(a) });
        // une revanche qui expire doit disparaitre de l'ecran de celui a qui
        // elle etait adressee, pas seulement de celui qui l'avait envoyee
        if (e.partie.reserve) {
          if (jeu === 'p4') p4PousseInvites(e.partie.reserve);
          else duelPousseInvites(e.partie.reserve, jeu);
        }
      }
    }
    p4DiffuseLobby();
    for (const j of jeux) if (j !== 'p4') duelDiffuseLobby(j);
  } catch (e) { console.warn('[p4]', e && e.message); }
}, 1000);

/* ---- boulier : la salle partagee ----
 * Une seconde suffit : les trois phases durent dix secondes ou plus, et le
 * decompte est calcule par le navigateur depuis l'echeance qu'on lui envoie.
 * Le TIRAGE, lui, part en une seule fois — les trente boules sont dans
 * l'evenement, et c'est le navigateur qui les lache une par une. */
function boulierDiffuse() {
  const now = Date.now();
  for (const [addr, set] of byAddr)
    for (const ws2 of set) send(ws2, { type: 'boulier', etat: game.boulierEtat(now, addr) });
  /* Les spectateurs non connectes voient la salle aussi : c'est ce qui donne
     envie de s'asseoir. Ils n'ont pas de `moi`, donc pas d'adresse a passer. */
  const publique = { type: 'boulier', etat: game.boulierEtat(now) };
  for (const ws2 of wss.clients) if (!ws2.addr && ws2.readyState === 1) send(ws2, publique);
}

const boulierInterval = setInterval(() => {
  try {
    const evs = game.boulierTick(Date.now());
    if (!evs.length) return;
    for (const ev of evs) {
      if (ev.type === 'boulierTirage') {
        persistSoon();
        /* Chacun recoit SES lignes : les grilles des autres ne le regardent
           pas, et cinquante grilles par joueur diffusees a tout le monde
           feraient un message par manche que personne ne lit. */
        for (const r of ev.resultats) {
          toAddr(r.addr, { type: 'boulierMien', manche: ev.manche, mise: r.mise,
                           lignes: r.lignes, payout: r.payout, net: r.net,
                           cagnotteGagnee: r.cagnotteGagnee, balance: r.balance });
          if (r.cagnotteGagnee > 0) {
            /* Un plein s'annonce meme sous le seuil habituel : c'est
               l'evenement que la salle entiere attend, et il tombe une fois
               sur 190 402. */
            tg.notifyPhoto(imageJeu('boulier'),
              `\ud83c\udfb1 <b>BOULIER JACKPOT</b>\n` +
              `${escHtml(game._p(r.addr).name)} hit <b>10/10</b> and took ` +
              `<b>${fmtAmt(String(r.cagnotteGagnee))} $SWOGE</b> \ud83d\udc15`);
          } else {
            const best = r.lignes.reduce((a2, l) => (l.n > a2 ? l.n : a2), 0);
            notifyTableWin(r.addr, 'boulier', { net: r.net, staked: r.mise, payout: r.payout,
              note: `${best}/10 on ${r.lignes.length} grid${r.lignes.length > 1 ? 's' : ''}` });
          }
        }
        delete ev.resultats;      // ils sont partis en prive, pas en diffusion
      }
      broadcast(ev);
    }
    boulierDiffuse();
  } catch (e) { console.warn('[boulier]', e && e.message); }
}, 1000);

const crashInterval = setInterval(() => {
  try {
    for (const ev of game.crashTick(Date.now())) {
      if (ev.type === 'crashRetrait') { crashDiffuse(ev); continue; }
      broadcast(ev);
      if (ev.type === 'crashFin') {
        // Chaque perdant apprend son solde : il a ete debite a la mise, mais
        // c'est maintenant que la manche est finie pour lui.
        for (const addr of ev.perdants)
          toAddr(addr, { type: 'crashPerdu', manche: ev.manche, point: ev.point,
                         balance: game.balanceStr(addr) });
      }
    }
  } catch (e) { console.warn('[crash]', e && e.message); }
}, 100);

// ---- jackpot pot + daily leaderboard + per-player quest progress ----
const metaInterval = setInterval(() => {
  broadcast({ type: 'meta', jackpot: game.jackpotStr(), leaderboard: game.leaderboard(cfg.LEADERBOARD_SIZE) });
  for (const [addr, set] of byAddr) {
    const qs = game.questState(addr), si = game.stakeInfo(addr), bs = game.bonusState(addr);
    for (const ws of set) { send(ws, { type: 'quests', quests: qs }); send(ws, { type: 'stakeInfo', ...si }); send(ws, { type: 'bonus', bonus: bs }); }
  }
}, 3000);

// ---- persist balances/state periodically (survives redeploys via a volume) ----
const saveInterval = setInterval(persist, cfg.SAVE_MS);

// ---- deposits ----
(async () => {
  try {
    // Resume from the persisted watermark so deposits made while the server was
    // down are still credited (seenTx dedupes anything already counted). On a
    // fresh install, SCAN_FROM_BLOCK (if set) re-credits historical deposits.
    supplyWei = await chain.totalSupply(); // for the % staked in stake notifs
    /* Le plafond de staking se calcule sur l'offre REELLE lue sur la chaine
       des qu'on l'a. La valeur du fichier de config n'est qu'un filet : si le
       jeton etait brule ou remis en circulation, un plafond fige sur un
       chiffre ecrit a la main finirait par ne plus vouloir dire 20 %. */
    if (supplyWei && !supplyWei.isZero()) game.offreTotale = supplyWei;
    const tipNow = chain.vault ? await chain.provider.getBlockNumber() : 0;
    let fromBlock = game.lastBlock || cfg.SCAN_FROM_BLOCK || tipNow;
    // only Telegram-notify deposits at/after the current tip, so a historical
    // re-scan (SCAN_FROM_BLOCK / resumed watermark) doesn't spam old deposits.
    const liveFrom = tipNow;
    chain.watchDeposits(fromBlock, (d) => {
      if (game.creditDeposit(d)) {
        /* TOUT DE SUITE, et pas dans une seconde : c'est l'evenement le plus
           cher du serveur. Une seconde de retard, c'est la fenetre pendant
           laquelle un redeploiement fait disparaitre un depot deja credite —
           la ligne reste au journal, et le solde ne l'a jamais vue. */
        persist();
        console.log(`[deposit] ${d.player} +${d.amount.toString()} (${d.tx})`);
        persistSoon();
        toAddr(d.player, { type: 'deposit', balance: game.balanceStr(d.player) });
        const amt = ethers.utils.formatUnits(d.amount, cfg.DECIMALS);
        if (d.block >= liveFrom && parseFloat(amt) >= cfg.NOTIFY_DEPOSIT_MIN) {
          tg.notifyPhoto(cfg.DEPOSIT_IMAGE, `💰 <b>New deposit</b>\n${short(d.player)} deposited <b>${fmtAmt(amt)} $SWOGE</b>\n<a href="${cfg.EXPLORER}/tx/${d.tx}">view tx ↗</a>`);
        }
      }
    }, (nextBlock) => { game.lastBlock = nextBlock; sante.noteBloc(); });
  } catch (e) { console.warn('deposit watch init failed:', e.message); }
  /* ---- ET LE COFFRE DES PARIS, AVEC SON PROPRE REPERE DE BLOC ----
   * Le meme guet, sur SwogeBetVault. Son repere est a part : les deux coffres
   * ne sont pas nes au meme bloc, et partager le repere ferait manquer au
   * second tous les depots anterieurs au premier passage du premier. */
  try {
    if (chainBet.vault) {
      const tipBet = await chainBet.provider.getBlockNumber();
      const fromBet = game.betLastBlock || cfg.BET_SCAN_FROM_BLOCK || tipBet;
      chainBet.watchDeposits(fromBet, (d) => {
        if (game.creditBetDeposit(d)) {
          persist();
          console.log(`[deposit bet] ${d.player} +${d.amount.toString()} (${d.tx})`);
          toAddr(d.player, { type: 'betDeposit', betBalance: game.betBalanceStr(d.player) });
          const amt = ethers.utils.formatUnits(d.amount, cfg.DECIMALS);
          if (d.block >= tipBet && parseFloat(amt) >= cfg.NOTIFY_DEPOSIT_MIN) {
            tg.notify(`🎯 <b>New bet deposit</b>\n${short(d.player)} deposited <b>${fmtAmt(amt)} $SWOGEBET</b>\n<a href="${cfg.EXPLORER}/tx/${d.tx}">view tx ↗</a>`);
          }
        }
      }, (nextBlock) => { game.betLastBlock = nextBlock; });
    }
  } catch (e) { console.warn('bet deposit watch init failed:', e.message); }
})();

server.listen(cfg.PORT, () => {
  console.log(`SWOGE Pusher server on :${cfg.PORT}`);
  console.log(`  vault=${cfg.VAULT_ADDRESS || '(none)'} signer=${chain.signerAddress || '(none)'} serverSeedHash=${game.serverSeedHash.slice(0,16)}…`);
  console.log(`  telegram=${tg.enabled() ? 'ON (chat ' + cfg.TG_CHAT_ID + ')' : 'OFF (set TG_BOT_TOKEN + TG_CHAT_ID)'}`);
  tg.notify('🟢 <b>SWOGE server online</b> — notifications actives'); // startup ping = quick check that TG works
  sante.demarre({ jeu: game, tg });
  /* ---- x402 ET BASE DES LE DEMARRAGE (lot Base, contrat §A.7 / §E.2, 27 septembre 2026) ----
     x402() etait construit a la premiere requete : Base (et x402 sur MCP) ne
     s'allumait qu'apres. Ici, la sonde /supported de Coinbase (gratuite) part tout
     de suite, puis toutes les 10 min ; tant qu'elle n'a pas repondu, le 402 est
     offert SANS Base. */
  try { demarreBase(); } catch (e) { console.error('[x402] Base start: ' + (e && e.message || e)); }
  /* Les commandes de depot SOL/USDT ouvertes avant l'arret sont relues sur le disque et suivies. */
  try { depot().demarre(); } catch (e) { console.error('[depot] start: ' + (e && e.message || e)); }
  /* Et celles du depot aux paris (bet_depot.js) : le meme chemin, vers le coffre des paris. */
  try { betDepot().demarre(); } catch (e) { console.error('[betdepot] start: ' + (e && e.message || e)); }
  /* ---- LES VIDEOS PAYEES AU CREDIT, REPRISES (14/10) ----
     Leurs reserves durables ont survecu a l'arret (credits.js) : le suivi reprend sous le meme
     identifiant (la page continue de la suivre) et regle chacune une fois ; sans identifiant xAI,
     la reserve est rendue. */
  try {
    const b = studioMedia.reprendVideos(Object.assign(depsMedia(), { cours: async () => 1, solde: credits().soldeDurable('video') }), credits().durables());
    if (b.reprises || b.rendues) console.log('[studio] credit videos after restart: ' + b.reprises + ' resumed, ' + b.rendues + ' refunded');
  } catch (e) { console.error('[studio] credit video resume: ' + (e && e.message || e)); }
  /* SWOGE Swap : chaque reserve durable « swap » rapprochee de sa passe ; sans passe vivante, rendue. */
  try {
    const b = swap.reprendReserves(credits().durables());
    if (b.gardees || b.rendues) console.log('[swap] reserves after restart: ' + b.gardees + ' kept, ' + b.rendues + ' refunded');
  } catch (e) { console.error('[swap] reserve resume: ' + (e && e.message || e)); }

  /* ---- LA COLONIE TOURNE, QUE QUELQU'UN REGARDE OU NON ----
   * Elle se relit sur le disque et reprend ou elle en etait : les positions
   * ouvertes avant la coupure se reglent au prix du moment, et le temps
   * ecoule pendant l'arret est du temps reel. Rien de ce qu'elle fait ne
   * touche l'argent des joueurs — sa tresorerie est du papier. */
  if (cfg.AI_COLONIE !== '1') {
    /* Eteinte, on le DIT. Une colonie absente en silence ressemble a une
       colonie qui n'a rien trouve. */
    /* On relit quand meme le disque : sans ca, la route aurait servi un etat
       NEUF — une tresorerie a son point de depart et zero trade, ce qui se
       lit comme « la colonie n'a rien fait » alors qu'elle est simplement
       eteinte. Relue, elle sert le dernier etat connu, date. */
    aiColonie.charge();
    console.log('[ai] colonie ETEINTE (AI_COLONIE=' + cfg.AI_COLONIE
      + ') — /ai/colonie sert le dernier etat relu sur disque, sans le faire avancer');
  }

  /* ---- LE MIROIR : SUIVRE LA COLONIE AVEC SON PROPRE ARGENT ----
   *
   * On le charge et on le pose sur la colonie meme quand il est inutilisable :
   * sans `MIROIR_CLE` il refuse de creer le moindre portefeuille, donc il n'a
   * rien a suivre, et l'ecran a besoin de savoir POURQUOI plutot que de voir un
   * bouton qui ne repond pas.
   *
   * ---- ET IL EST POSE AVANT QUE LA COLONIE DEMARRE ----
   *
   * `demarre()` joue un tour TOUT DE SUITE, et c'est ce tour-la qui regle les
   * positions restees ouvertes pendant la coupure — au prix du moment. Pose
   * apres, le miroir manquait exactement ces ventes : le joueur gardait un
   * jeton que la colonie avait vendu, sans signal pour le lui reprendre, et il
   * aurait fallu qu'il appuie sur Stop pour s'en defaire. Un redeploiement par
   * jour suffit a produire ce cas.
   *
   * Le mode est ecrit au demarrage, en toutes lettres. Un serveur qui signerait
   * des transactions avec l'argent de joueurs sans le dire dans son journal de
   * demarrage est un serveur dont personne ne sait ce qu'il fait. */
  /* La banque papier lit la colonie (03/10/2026) : apres chaque verdict, les jetons de cinq bras lui
     sont proposes (voir `proposeALaBanque` dans ai_colonie.js). Elle chiffre et vend en papier, sur
     les quoteurs du miroir en lecture seule ; le miroir ne la voit pas. Posee avant le premier tour. */
  if (banquePapier) aiColonie.poseBanquePapier(banquePapier);
  try {
    miroir.charge();
    aiColonie.poseMiroir(miroir);
    /* Et dans l'autre sens : le miroir est le seul a savoir ce qu'une piscine
       rend VRAIMENT, parce qu'il le demande au quoteur avant chaque vente. */
    miroir.poseColonie(aiColonie);
    const p = miroir.pret();
    if (!p.ok) {
      console.log('[miroir] ETEINT : ' + p.pourquoi
        + ' — aucun portefeuille ne peut etre cree, et l ecran le dit');
    } else if (!miroir.EXECUTE) {
      console.log('[miroir] ESSAI (MIROIR_EXECUTE=0) — les ordres sont chiffres et journalises,'
        + ' RIEN n est envoye sur la chaine. Passer a 1 fait signer de l argent reel.');
    } else {
      console.warn('[miroir] REEL (MIROIR_EXECUTE=1) — ce serveur SIGNE avec l argent des joueurs.\n'
        + '         Plafond ' + miroir.MAX_ETH + ' ETH par portefeuille, '
        + miroir.MIROIRS_MAX + ' miroirs actifs au plus, ' + miroir.ORDRE_MAX_ETH + ' ETH par ordre.');
    }
  } catch (e) {
    console.warn('[miroir] non demarre :', e.message);
  }

  /* Et maintenant seulement, la colonie part — miroirs branches, donc le
     premier tour, celui qui solde ce que la coupure a laisse ouvert, est suivi
     comme les autres. */
  if (cfg.AI_COLONIE === '1') {
    try {
      aiColonie.demarre();
      /* Les colonies de perpetuels : PAPIER, aucune cle, aucun ordre. */
      aiPerp.demarre();
      console.log('[ai] colonie demarree — vue publique sur /ai/colonie');
    } catch (e) {
      console.warn('[ai] colonie non demarree :', e.message);
    }
  }

  if (process.env.KLING_TG !== '0') klingTg.demarre();
  /* Les lancements de Base : un tour toutes les 30 s (une lecture de journaux), la derniere heure au premier demarrage. */
  baseLancements.demarre();
  /* Les annonces d'outils : premier releve 2 min apres le demarrage (tout est cable), puis chaque minute. */
  if (process.env.ANNONCES !== '0') setTimeout(() => annonces.demarre(), 2 * 60e3).unref();

  if (process.env.OBSERVATOIRE === '1') {
    observatoire.demarre();
    console.log('[observatoire] Solana, Ethereum, Robinhood : observation' + (banquePapier ? ' + banque PAPIER sur devis (rien n est signe, le miroir ne la suit pas)' : ' seule') + ' — vue publique sur /ai/observatoire');
  }

  /* ---- LE RELEVE PAPIER PARTAGE DE PREDICT ----
   * Un seul bot BNB tourne ici, en continu, et son releve (win / raté, P/L de
   * la banque) persiste et se sert a tout le monde par /predict/etat — comme
   * la colonie. PAPIER : aucune cle, aucun ordre. Eteint par PREDICT_AI=0, il
   * relit quand meme le disque pour servir le dernier releve daté. */
  try {
    if (process.env.PREDICT_AI === '1') {
      predictServeur.demarre();
      console.log('[predict] releve papier partagé demarré — vue publique sur /predict/etat (BNB, papier)');
    } else {
      /* Eteint par defaut, comme la colonie (AI_COLONIE=1) : on relit quand
         meme le disque pour servir le dernier releve daté sur /predict/etat. */
      predictServeur.charge();
      console.log('[predict] releve ETEINT (PREDICT_AI!=1) — /predict/etat sert le dernier releve relu sur disque');
    }
  } catch (e) {
    console.warn('[predict] releve non demarré :', e.message);
  }

  /* Etage 1 PancakeSwap : lit les vrais rounds + côtes, devine, porte EV — tout
     PAPIER, aucune cle, aucun ordre. Eteint par defaut (PREDICT_PANCAKE=1). */
  try {
    if (process.env.PREDICT_PANCAKE === '1') {
      predictPancake.demarre();
      console.log('[pancake] etage 1 demarré — /predict/pancake (vrais rounds BNB, papier, porte EV)');
    } else {
      predictPancake.charge();
      console.log('[pancake] ETEINT (PREDICT_PANCAKE!=1) — /predict/pancake sert le dernier releve relu');
    }
  } catch (e) {
    console.warn('[pancake] etage 1 non demarré :', e.message);
  }

  /* Etage 2 PancakeSwap : les VRAIS BNB, portefeuille dedie sur BSC. Trois
     verrous pour un vrai pari : PREDICT_PANCAKE_EXECUTE=1 + AI_OWNER (reverifie
     ici) + Play. La boucle ne tourne que si l'etage PancakeSwap est activé du
     tout ; elle n'agit que sur les comptes actifs et ne signe que sous EXECUTE. */
  try {
    predictPancakeReel.charge();
    if (process.env.PREDICT_PANCAKE === '1' || process.env.PREDICT_PANCAKE_EXECUTE === '1') {
      predictPancakeReel.demarreBoucle();
      console.log('[pancake] etage 2 en veille — ' + (predictPancakeReel.EXECUTE ? 'ARMÉ (EXECUTE=1) : Play signe de vrais BNB' : 'dry run (EXECUTE!=1)'));
    } else {
      console.log('[pancake] etage 2 chargé, boucle non demarrée (PREDICT_PANCAKE!=1)');
    }
  } catch (e) {
    console.warn('[pancake] etage 2 non demarré :', e.message);
  }

  /* ---- LES ACHATS DE $SWOGEBET PASSENT DANS LE CANAL ----
   *
   * Le bot n'annoncait que ce qui se passe DANS le casino — gains, brulages,
   * mises en jeu. Rien du marche. Le veilleur lit la piscine v3 et annonce
   * chaque achat, avec son image.
   *
   * Il demarre a la POINTE de la chaine : sinon ce premier lancement
   * deverserait tout l'historique d'un coup. Et il se tait tant qu'il n'a pas
   * lu l'ordre des jetons de la piscine — une annonce qui confond achat et
   * vente serait pire que pas d'annonce. Il est pose sur `global` pour qu'un
   * essai puisse le jouer sans attendre une minuterie. */
  try {
    const { VeilleurAchats } = require('./swogebet_achats');
    global.veilleurSwogebet = new VeilleurAchats({ provider: chain.provider, tg }).demarre();
    console.log('[swogebet] veille des achats demarree');
  } catch (e) {
    console.warn('[swogebet] veille non demarree :', e.message);
  }

  /* ---- le calendrier des paris s'alimente tout seul ----
   *
   * Sans cle, rien ne part sur le reseau et le calendrier reste celui du
   * depot : c'est le comportement d'avant, inchange.
   *
   * Les rencontres ne coutent AUCUN credit (endpoint /events), donc on peut
   * les reprendre deux fois par jour. Les scores coutent, donc une fois par
   * jour et seulement pour les ligues qui ont une rencontre finie. Le detail
   * du budget est dans EXPLOITATION.md, section 8.
   *
   * Le reglement, lui, reste A LA MAIN — c'est la meme raison qu'ailleurs
   * dans ce fichier : un service de resultats qui se trompe paie les
   * mauvaises personnes sans que personne ne le sache. On se contente donc
   * d'envoyer la liste sur Telegram, avec le score et la commande a lancer.
   * Une liste ecrite dans un journal que personne ne lit laisserait les paris
   * ouverts indefiniment. */
  /* Le rappel est nomme et pose sur `global` pour qu'un test puisse le
     jouer : sinon il n'est atteignable qu'apres une vraie minuterie et un
     vrai appel reseau, c'est-a-dire jamais en test. C'est le SEUL chemin par
     lequel le serveur paie tout seul — il doit pouvoir etre exerce. */
  /* `opts.passe` (lot 4, 10/10/2026) : 'quotidienne' (la releve payante, a
     chaque demarrage et toutes les 24 h) ou 'frequente' (la passe ESPN de
     2 h, seulement si PARIS_SCORES_ESPN=regle). Sans opts : comme avant. */
  const reglementAuto = (finis, opts) => {
    const frequente = !!(opts && opts.passe === 'frequente');
    /* Le tri est fait par le module d'import, qui ne connait pas le moteur —
       il ne peut donc pas payer tout seul. Le paiement se fait ICI, par le
       meme appel que la route d'admin. */
    const { auto, mains } = parisImport.trieReglements(
      finis, (id) => game.engagementMatch(id), Date.now());

    const faits = [], rates = [];
    for (const f of auto) {
      try {
        /* ---- LE SCORE, PAS LA LETTRE ----
         * `f.score` — « 2-1 » — est fourni par l'import depuis toujours, et
         * la ligne de journal juste en dessous l'affiche. On passait quand
         * meme `f.resultat`, ce qui le jetait.
         * Deux consequences, et la seconde arrete tout : le score n'etait
         * jamais garde, donc irrecuperable ; et depuis que les rencontres
         * portent six marches, `regleMatch` REFUSE la lettre des qu'un pari
         * demande le score — « les deux equipes marquent » ne se lit pas dans
         * un « 1 ». Tout match de football portant un tel pari tombait donc
         * en reglement manuel, en silence, dans la liste des rates. */
        const r = game.regleMatch(f.id, f.score || f.resultat);
        faits.push({ f, r });
        /* L'heure du vrai reglement, pour l'ombre (lot 4) : dans SON try,
           APRES faits.push — un volume plein ne doit jamais envoyer une
           rencontre payee dans « rates » (un ⚠️ trompeur) ni sauter persist(). */
        try {
          const mr = paris.match(f.id);
          reglementJournal.noteRegle(f.id, Date.now(), f.score || f.resultat, 'auto',
            { source: f.source === 'espn' ? 'espn' : 'scores', ligue: mr && mr.source ? mr.source.ligue : null });
        }
        catch (e) { console.log('[reglement] journal : reglement non note —', e.message); }
        notifyBetsSettled(r);
        console.log('[paris] auto', JSON.stringify({ match: f.id, score: f.score, ...r }));
      } catch (e) {
        /* « already settled » arrive normalement : un reglement a la main est
           passe avant. Ce n'est pas une panne, mais ca se dit. */
        rates.push({ f, erreur: e.message });
        console.log('[paris] auto REFUSE', f.id, ':', e.message);
      }
    }
    if (faits.length) persist();

    const l = [];
    for (const { f, r } of faits) {
      l.push(`✅ ${escHtml(f.domicile)} <b>${escHtml(f.score)}</b> ${escHtml(f.exterieur)}` +
             ` · <code>${escHtml(f.id)}</code> → <b>${escHtml(f.resultat)}</b>` +
             ` · ${r.gagnants} payé(s), ${fmtExact(r.paye)} $SWOGE`);
    }
    /* Ce qui n'a PAS ete regle doit ressortir aussi visiblement que le
       reste, avec sa raison : sinon on croit que tout est fait.
       ---- LE CANAL PUBLIC NE SE REPETE PAS TOUTES LES 2 H (lot 4) ----
       TG_CHAT_ID est PUBLIC. En passe frequente, on ne publie que les
       reglements faits et les rencontres « a la main » NOUVELLES : jamais
       « finie depuis trop peu » (`attente` : elle se reglera seule), et
       jamais une rencontre deja annoncee dans les 24 h (AET/PEN, fermee…,
       l'heure de l'annonce est gardee sur le volume). La quotidienne publie
       tout, comme avant, et note ses annonces. paris_auto.test.js compte les
       ENVOIS (le carnet de telegram.js tronque le texte a 90 caracteres). */
    const tAnnonce = Date.now();
    const annoncees = [];
    let publiees = 0;
    for (const f of mains) {
      if (frequente) {
        if (f.attente) continue;
        let deja = false;
        try { deja = reglementJournal.annonceRecente(f.id, tAnnonce); } catch (e) { deja = false; }
        if (deja) continue;
      }
      if (!f.attente) annoncees.push(f.id);
      publiees++;
      /* Un score marque « a la main » peut compter la prolongation : on ne
         l'annonce PAS comme un resultat a payer (08/10/2026). Et pour une
         rencontre fermee par l'import, combien de tickets ont ete poses
         apres son heure reelle — ceux-la n'ont pas ete pris a l'aveugle. */
      const m = paris.match(f.id);
      const tard = m && m.ferme ? (game.paris || []).filter((p) => !p.regle && p.t >= m.debut
        && (p.jambes || [{ match: p.match }]).some((j) => j.match === f.id)).length : 0;
      l.push(`⏸️ ${escHtml(f.domicile)} <b>${escHtml(f.score)}</b> ${escHtml(f.exterieur)}` +
             ` · <code>${escHtml(f.id)}</code>` +
             (f.aMain ? (f.score ? ` → <b>score à 90' à saisir</b>` : ` → <b>résultat à saisir</b>`) : ` → <b>${escHtml(f.resultat)}</b>`) +
             ` · <i>${escHtml(f.raison)}</i>` +
             (tard ? ` · ⚠️ ${tard} ticket(s) posé(s) après l'heure réelle` : ''));
    }
    /* Les echecs aussi (relecture du lot 4) : un echec qui dure (« already
       settled », une lettre refusee) serait sinon republie toutes les 2 h.
       Meme regle que les rencontres a la main : la passe frequente ne redit
       pas un meme echec (rencontre et message) annonce dans les 24 h ; la
       quotidienne le redit, comme avant, et le note. */
    for (const { f, erreur } of rates) {
      const cle = 'echec|' + f.id + '|' + String(erreur).slice(0, 80);
      if (frequente) {
        let deja = false;
        try { deja = reglementJournal.annonceRecente(cle, tAnnonce); } catch (e) { deja = false; }
        if (deja) continue;
      }
      annoncees.push(cle);
      l.push(`⚠️ <code>${escHtml(f.id)}</code> · ${escHtml(erreur)}`);
    }
    if (!l.length) return;
    /* L'heure de chaque annonce « a la main », sur le volume (lot 4). Jamais
       bloquant : au pire, la passe frequente repostera. */
    try { reglementJournal.noteAnnonces(annoncees, tAnnonce); } catch (e) { /* jamais bloquant */ }

    const tete = faits.length
      ? `⚽ <b>${faits.length} rencontre(s) réglée(s) automatiquement</b>`
      : `⚽ <b>${publiees} rencontre(s) à régler à la main</b>`;
    const pied = publiees
      ? `\n\nPour celles en attente : <code>/paris/regle?match=…&amp;resultat=…</code>`
      : '';
    tg.notify(tete + '\n\n' + l.slice(0, 14).join('\n') +
              (l.length > 14 ? `\n• … et ${l.length - 14} autre(s)` : '') + pied);
  };
  global.__swogeReglementAuto = reglementAuto;
  /* Le second verrou ne depend plus d'un visiteur : une passe tout de suite,
     puis la cadence de `verrouFrais` (voir sa tete). */
  verrouFrais(Date.now());
  setInterval(() => verrouFrais(Date.now()), Math.min(VERROU_PROCHE_MS, VERROU_LARGE_MS)).unref();
  /* ---- ON NE PAIE PLUS DE SCORE POUR CE QUI NE PORTE AUCUN PARI ----
   * Un score ne sert qu'a regler. `engagementMatch` rend ce que la maison
   * devrait SORTIR sur cette rencontre si la pire issue tombait, en ne
   * comptant que les paris NON REGLES : zero veut donc dire « rien n'attend
   * ici », qu'il n'y ait jamais eu de pari ou qu'ils soient tous tranches.
   * C'est exactement la question que l'import a besoin de poser, et le
   * module ne connait pas le moteur — d'ou ce rappel. */
  /* Le troisieme rappel (lot 4) : l'engagement lui-meme, pour que l'ombre
     ESPN trie avec le meme plafond que la vraie passe. */
  calendrierAuto = parisImport.planifie(reglementAuto,
                                        (id) => game.engagementMatch(id) > 0,
                                        (id) => game.engagementMatch(id));
  /* ---- LE DIRECT EN JEU, OBSERVATION SEULEMENT (lot 7, 11/10/2026) ----
   * Eteint tant que PARIS_EN_JEU n'est pas `observe` (le defaut est vide) :
   * aucune minuterie, aucun credit. Allume, il paie par `appel` du socle en
   * classe 2 (part du jour moins 80, revérifiee a chaque releve), sous ses
   * propres plafonds (3 000 sur toute l'observation, 400 par jour), et lit
   * ESPN par la passe partagee ci-dessus. Il ne lit le moteur que pour savoir
   * si une rencontre est deja reglee ; il n'y ecrit rien. */
  enJeu = parisEnJeu.planifie({
    cle: !!process.env.ODDS_API_KEY,
    appel: parisImport.appel,
    catalogue: () => paris.catalogue().matchs,
    lisEspn: (lot, t, prendre) => directSuivies(lot, t, prendre),
    estRegle: (id) => !!(game.parisRegles && game.parisRegles[id]),
    quota: () => {
      const q = parisImport.etatQuota();
      return { depense: q.depenseDuJour, part: parisImport.partDuJour(q.reste), reserve: parisImport.RESERVES_CLASSE[2] };
    },
    projection: () => {
      const q = parisImport.etatQuota();
      const p = parisImport.projectionMois(q);
      return p ? { credits: p.credits, jourDuMois: p.jourDuMois, mois: String(q.vu).slice(0, 7) } : null;
    },
  });
  /* ---- LE VERROU D'HEURE REELLE DU TENNIS (11/10/2026) ----
   * Sa propre minuterie, a part de `verrouFrais` : la passe large du football
   * peut durer (huit secondes par journee refusee, ligue apres ligue), et le
   * tennis vendu ferme si son appariement a plus de 150 s. Il ne fait que
   * FERMER plus tot (poseHeuresReelles) ; la vente du tennis au marche est
   * revérifiee par paris.ouvert a chaque pari. La ligne de demarrage est dite
   * meme eteint. */
  tennisArme = tennisVerrou.planifie({
    catalogue: () => paris.catalogue().matchs,
    pose: (par, t) => paris.poseHeuresReelles(par, t),
  });
  /* ---- LA COMMUNAUTE $SWOGE SUR TELEGRAM (11/10/2026) ----
   * New holder / Believer / Paper hand et le releve quotidien, sur le canal
   * PUBLIC (ce sont des annonces de communaute, comme les depots). ETEINT tant
   * que TG_COMMUNAUTE est vide : aucune minuterie, aucune requete. Le noeud
   * officiel seulement (Blockscout repond par un defi Cloudflare). La maison
   * n est jamais un detenteur : memes adresses que les compteurs (AI_OWNER,
   * COMPTEURS_MAISON, X402_PAYTO — le tresor —, inscriptions), plus les
   * comptes maison, le portefeuille de gaz x402, le signataire, les deux
   * coffres et le portefeuille dedie du launchpad V4 (relecture du 12/10 : il
   * echange SWOGE ↔ jeton de test et recoit 10 000 $SWOGE, il aurait compte
   * comme detenteur). Voir communaute.js. */
  communaute = require('./communaute').planifie({
    tg: { notify: (t) => tg.notify(t), notifyPhoto: (p, t) => tg.notifyPhoto(p, t) },
    maison: () => {
      const m = new Set(adressesMaison());
      for (const a of cfg.COMPTES_MAISON) m.add(a);
      if (x402V && x402V.porteGaz) m.add(x402V.porteGaz.toLowerCase());
      if (chain.signerAddress) m.add(chain.signerAddress.toLowerCase());
      for (const a of [cfg.VAULT_ADDRESS, cfg.BET_VAULT_ADDRESS]) if (a) m.add(String(a).toLowerCase());
      /* le deployeur V4 et son jumeau WETH partagent le meme portefeuille (deployeur_v4.json) ;
         son adresse seulement, sans jamais creer la cle */
      const dv4 = deploiementV4.adresse();
      if (dv4) m.add(dv4);
      return m;
    },
    imageCle: !!process.env.OPENAI_API_KEY,     // sa PRESENCE, jamais sa valeur
  });
  /* Le detecteur smart money (13/10/2026) : LECTURE SEULE de la chaine et de
     GeckoTerminal/DexScreener ; alertes et rapport au PROPRIETAIRE seul
     (notifyPrive : TG_BACKUP_CHAT_ID, conversation privee verifiee), jamais
     sur le canal public. SMART_MONEY vide = rien (ni minuterie, ni requete,
     ni fichier). L'URL du noeud (SMART_RPC_URL) n'est jamais journalisee. */
  /* L'analyste du brief (15/10/2026, smart_signaux.js) : la colonie lui prete
     ses lecteurs (capitalisation, liquidite, taxe : `faitsPourSmart`) et recoit
     ses verdicts ACHETER/SURVEILLER comme un signal OBSERVE (`signalSmart`,
     COLONIE_SMART_SIGNAL=observe par defaut : rien n'est achete). */
  /* Le brief v2 (15/10/2026, apres JUDGEBOT) : les lancements Pons et
     IGNITION lus sur la chaine toutes les 60 s (smart_lancements.js). Leurs
     signaux arrivent a la colonie par le meme `signalSmart`, avec leur SOURCE :
     une ligne d'audit chacune, jamais un achat. Un jeton encore sur sa courbe
     n'a pas de prix DexScreener : la colonie lit celui de la courbe suivie. */
  /* Le contexte de marche BTC/ETH (22/10/2026, marche_contexte.js) : un releve CoinGecko par heure (le
     premier 60 s apres le demarrage), 90 jours rattrapes une fois. Par la cle de la colonie quand elle
     est dans son budget du mois a l'instant du releve — et elle l'est la plupart du temps : la colonie
     suit la ligne du prorata (utilises = permis ±2 sur les 8 releves de /ai/colonie du 15 au 21/10),
     porte ouverte 7 fois sur 8 ; ~630–722 credits par mois debites du meme compteur (0,6–0,7 % de
     CG_CREDITS_MOIS). Sinon l'hote public, sans cle. La colonie et le carnet des lancements le lisent
     pour DECOUPER leurs bilans (parBtc24h…), jamais pour decider. MARCHE_CONTEXTE=0 l'eteint (la serie
     deja sur le disque sert encore le passe). */
  marcheContexte = require('./marche_contexte').cree({ dossier: cfg.DATA_DIR,
    cle: { valeur: () => aiColonie.cleCoingecko(), porte: () => aiColonie._porte(), dansLeBudget: () => aiColonie.cleDansLeBudget(), debite: () => aiColonie.debiteCg() } });
  marcheContexte.planifie();
  aiColonie.fournisseurMarche(() => marcheContexte);
  /* 16/10 : le canal PUBLIC des alertes (SMART_PUBLIC_TG_CHAT, smart_public.js) part par notifyChat */
  smartMoney = require('./smart_money').planifie({ tg: { notifyPrive: (t) => tg.notifyPrive(t), notifyChat: (c, t) => tg.notifyChat(c, t) }, dossier: cfg.DATA_DIR, explorer: cfg.EXPLORER,
    faits: (a) => aiColonie.faitsPourSmart(a), surVerdict: (v) => aiColonie.signalSmart(v), surSignalV2: (v) => aiColonie.signalSmart(v),
    mesureSmart: (src) => aiColonie.mesureSourceSmart(src),
    /* 22/10 : le carnet des lancements decoupe ses naissances par le marche BTC/ETH (observation) */
    marche: (t) => (marcheContexte ? marcheContexte.contexteA(t) : null),
    /* 23/10 : l'observateur de courbe precoce compare ses lignes a « achete ou retenu »,
       en LECTURE SEULE (aucune ecriture dans l'audit de la colonie). */
    reference: () => aiColonie.referenceAudit() });
  aiColonie.fournisseurPrixCourbe((a) => smartMoney.instance.prixCourbe(a));
  /* AgentLife (18/10/2026, agentlife.js) : les alertes de l'autre bot du proprietaire, lues toutes
     les 5 min, deviennent des OMBRES de la colonie par le meme `signalSmart` (une ligne d'audit par
     type d'alerte), jamais un achat. AGENTLIFE_SIGNALS_KEY absente = rien. */
  agentLife = require('./agentlife').cree({ dossier: cfg.DATA_DIR, surAlerte: (v) => aiColonie.signalSmart(v) });
  agentLife.planifie();
  aiColonie.fournisseurAgentlife(() => agentLife.etat());
  /* Le solde The Odds API, lu dans le compteur que les en-tetes tiennent deja a
     jour (0 credit) : toutes les 30 min, premiere lecture 2 min apres le
     demarrage (alerte_solde.odds). */
  {
    const litOdds = () => { try { alerteSolde.odds(parisImport.etatQuota()); } catch (e) { /* jamais bloquant */ } };
    setTimeout(() => {
      litOdds();
      /* une seule fois dans la vie du volume : la preuve que le canal prive recoit */
      alerteSolde.bonjour('🔔 <b>Alertes de solde bas armées</b> (message unique).\nTu seras prévenu ici, en privé, quand une API n’a plus de crédit : '
        + 'The Odds API (sous 20 % ou au rythme qui n’atteint pas le 1er), Anthropic, OpenAI, xAI, OpenRouter, DeepSeek, Mistral, Venice, Perplexity, Kling, facilitateurs x402.');
    }, 2 * 60000).unref();
    setInterval(litOdds, 30 * 60000).unref();
  }
  /* Le post quotidien sur X, arme seulement si ses cinq cles sont la ; la
     copie part sur le Telegram avec le lien du post. Depuis le 11/10/2026 chaque
     post parle d un produit : le jeu et la colonie lui donnent ses chiffres
     vivants (cagnotte du Boulier, personnages vivants, lectures de la colonie),
     lus au moment du post, jamais ecrits en dur. */
  xQuotidien = xPost.planifie((p) => tg.notifyPhoto(p.image, p.texte + '\n' + p.url), { game, colonie: aiColonie });
  /* Le bot repond a /id en prive, et a /launch partout (tg_lance.js, 03/10). */
  /* « Swoge me » (tg_swogeme.js, 18/10) : la photo de profil d'un nouveau membre, en portrait SWOGE, s'il clique. */
  const tgSwogeme = require('./tg_swogeme').cree({ jeton: () => cfg.TG_BOT_TOKEN, dossier: cfg.DATA_DIR, actif: () => studioOpenai.actif(),
    retouche: async ({ image, prompt }) => {
      const r = await studioOpenai.images({ prompt, n: 1, format: '1:1', image, qualite: 'medium' });
      return { url: (r.urls || [])[0] || null, coutUsd: studioMedia.coutOpenai(r.usage) };
    } });
  tgCmd = tgCommandes.planifie({ lanceur: tgLance, swogeme: tgSwogeme });
  /* Les agents par jeton postent tout seuls SEULEMENT si AGENT_HORLOGE=1 : eteint
     par defaut, donc rien ne poste en prod tant que le proprietaire ne l allume pas. */
  horlogeAgents = agentHorloge.planifie({ registre: REGISTRE_AGENTS, feed: MUR_AGENTS, fuel: FUEL_AGENTS, pense: (a) => penseAgent(a) },
    { actif: process.env.AGENT_HORLOGE === '1', periodeMs: 5 * 60000 });
  if (process.env.AGENT_HORLOGE === '1') console.log('[agent] horloge ARMEE (agents par jeton)'); else console.log('[agent] horloge ETEINTE (AGENT_HORLOGE != 1)');
  /* AUTO-FINANCEMENT DU CARBURANT DEPUIS LES FRAIS (#6), seulement si l horloge est armee.
     Toutes les 30 min : NOTRE part de frais par jeton → carburant (cascade). Par defaut en ESSAI
     (AGENT_FEE_AUTO != 1) : il JOURNALISE ce qu il crediterait, sans rien crediter — mesurer d abord. */
  if (process.env.AGENT_HORLOGE === '1') {
    financeInterval = setInterval(() => { financeAgents().catch((e) => console.error('[finance] ' + ((e && e.message) || e))); }, 30 * 60000);
    if (financeInterval.unref) financeInterval.unref();
    console.log('[finance] auto-financement ' + (AGENT_FEE_AUTO ? 'ACTIF (credite)' : 'en ESSAI (AGENT_FEE_AUTO!=1 : journalise seulement)'));
  }
});

function shutdown() {
  clearInterval(niveauInterval); clearInterval(prixInterval); clearInterval(prixMondeInterval); clearInterval(backupInterval); clearInterval(graineInterval); clearInterval(purgeInterval); clearInterval(stepInterval); clearInterval(bcInterval); clearInterval(metaInterval); clearInterval(saveInterval); clearInterval(pokerInterval); clearInterval(crashInterval); clearInterval(p4Interval); clearInterval(battement); clearInterval(compteInterval);
  if (calendrierAuto) calendrierAuto.arrete();
  if (enJeu) enJeu.arrete();
  if (tennisArme) tennisArme.arrete();
  if (communaute) communaute.arrete();
  if (smartMoney) smartMoney.arrete();      // sauvegarde de la base, synchrone
  if (marcheContexte) marcheContexte.arrete();
  if (xQuotidien) xQuotidien.arrete();
  if (tgCmd) tgCmd.arrete();
  if (horlogeAgents) horlogeAgents.arrete();
  if (financeInterval) clearInterval(financeInterval);
  persistComplet(); // instantane complet : rien ne se perd au redeploiement
  /* Le journal ecrit en differe pour ne pas ouvrir mille descripteurs : ce
     qui attend encore doit partir maintenant, sinon les dernieres manches
     jouees avant un redeploiement n'auront jamais existe. */
  journal.draine(() => { server.close(); process.exit(0); }, 2000);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
