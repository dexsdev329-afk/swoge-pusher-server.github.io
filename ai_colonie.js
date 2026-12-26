'use strict';
/* ============================================================================
 * LA COLONIE : ELLE S'ORGANISE ELLE-MEME
 *
 * « Faut vraiment qu'il récolte un maximum de données et qu'il soit
 *   intelligent. S'ils ont besoin de plus d'agents ils peuvent s'auto-
 *   développer, se multiplier, ou plus de maisons, ou un nouveau service.
 *   Ils peuvent changer l'ordre s'ils pensent que les services seraient mieux
 *   dans un autre ordre. Ils ont tous les droits dans ce monde. Mais leur
 *   objectif c'est réussir à augmenter les sous. »
 *
 * Trois libertes reelles, et une frontiere.
 *
 * ---- CE QU'ILS PEUVENT VRAIMENT FAIRE ----
 *
 * 1. CHANGER L'ORDRE. Les gardes ne sont plus enchaines dans le code : leur
 *    ordre est une donnee, et il est REVU sur ce qu'on a mesure. Chaque garde
 *    connait son taux de refus et ce que ses donnees coutent en appels. Celui
 *    qui refuse beaucoup pour pas cher passe devant — et comme les lectures
 *    sont paresseuses, un refus precoce fait ECONOMISER tous les appels des
 *    gardes suivants. Ce n'est pas un reglage cosmetique : c'est le nombre de
 *    jetons qu'on arrive a analyser par tour, et il se mesure.
 *
 * 2. SE MULTIPLIER. Un agent surveille sa propre memoire. Quand une de ses
 *    cases a beaucoup d'observations mais une VARIANCE enorme — tantot +40 %,
 *    tantot -30 % — cette case ne predit rien : la coupe est au mauvais
 *    endroit. L'agent engendre alors un specialiste qui recoupe cette case
 *    avec un autre trait. Le petit vit s'il fait mieux que son parent sur la
 *    meme case, et il est retire sinon. Sans cette condition, « ils se
 *    multiplient » finit en trois cents agents qui ne savent rien.
 *
 * 3. CHOISIR LEURS SERVICES. Chaque source porte son releve : essais,
 *    reponses, echecs. Une source qui cesse de repondre sort de la rotation et
 *    elle est NOMMEE a l'ecran. Une source qui n'a jamais rien rendu d'utile
 *    sur cette chaine est nommee aussi, plutot que passee sous silence.
 *
 * ---- ET LA FRONTIERE ----
 *
 * Ils ne peuvent pas ecrire de nouveaux vetos. Les regles de securite — le
 * honeypot, le porteur qui tient tout, le portefeuille qui fait tout le
 * volume, les bornes de mise du Banquier — sont dans le code, et aucun
 * apprentissage ne les desserre. Un systeme qui peut apprendre a lever sa
 * propre garde l'apprend toujours, et exactement une fois.
 *
 * De la meme facon, sa tresorerie est du PAPIER. Aucune transaction n'est
 * signee, et ce module n'a aucun chemin vers `state.json` : un defaut ici doit
 * pouvoir couter zero centime a qui que ce soit.
 *
 * ---- CE QU'IL NE FABRIQUE JAMAIS ----
 *
 * Une position s'ouvre au prix REEL lu a l'instant et se ferme au prix REEL
 * d'une lecture plus tard. Quand un service ne repond pas, le champ reste
 * INCONNU — et l'inconnu ne rapporte jamais de points a un jeton.
 * ==========================================================================*/
const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const tgCanal = require('./tg_canal');   /* un canal Telegram public comme source d'adresses */
/* Qui avait achete avant le regard, juge au resultat du jeton (voir portefeuilles.js) : une mesure, aucune decision. */
const PF = require('./portefeuilles').cree({ fichier: path.join(cfg.DATA_DIR, 'portefeuilles.json') });

const FICHIER = path.join(cfg.DATA_DIR, 'ai_colonie.json');
const TMP = FICHIER + '.tmp';
/* ---------------------------------------------------------------- reglages */
/* ==========================================================================
 * GECKOTERMINAL : LIBRE, OU AVEC UNE CLE COINGECKO
 *
 * Les memes donnees, par trois portes differentes.
 *
 *   LIBRE      api.geckoterminal.com — sans cle, ~30 appels par minute PARTAGES
 *              entre tout le monde. C'est ce qu'on utilise par defaut, et ca
 *              marche : c'est ce qui a servi jusqu'ici.
 *   DEMO       api.coingecko.com/api/v3/onchain — entete `x-cg-demo-api-key`.
 *   PRO        pro-api.coingecko.com/api/v3/onchain — entete `x-cg-pro-api-key`.
 *
 * Une cle CoinGecko ne s'utilise PAS sur api.geckoterminal.com : ce domaine ne
 * la lit pas. Il faut passer par les points d'entree `/onchain` de CoinGecko —
 * c'est le meme service et la meme forme de reponse, donc rien d'autre ne
 * change dans ce fichier.
 *
 * ---- POURQUOI ON SONDE AU LIEU DE DEMANDER ----
 *
 * Une cle Demo et une cle Pro ne se distinguent pas a l'oeil, et se tromper de
 * porte donne un 401 qu'on lirait comme « la cle est mauvaise ». On essaie donc
 * les deux, UNE fois, et on retient celle qui a repondu. Le resultat est ecrit
 * dans le journal du serveur : sans ca, une cle Pro posee dans un compte Demo
 * ferait echouer chaque lecture sans que personne comprenne pourquoi.
 *
 * ---- ET LA CLE EST UN BONUS, JAMAIS UNE DEPENDANCE ----
 *
 * Si elle est refusee, epuisee, ou si le quota tombe en pleine journee, on
 * retombe sur l'acces libre — c'est-a-dire sur le comportement d'avant. Une
 * amelioration qui, en tombant, casse ce qui marchait avant n'est pas une
 * amelioration.
 * ======================================================================== */
const GT_LIBRE = 'https://api.geckoterminal.com/api/v2/networks/robinhood';
const CG_DEMO = 'https://api.coingecko.com/api/v3/onchain/networks/robinhood';
const CG_PRO = 'https://pro-api.coingecko.com/api/v3/onchain/networks/robinhood';
const GT = GT_LIBRE;   /* le defaut, et le repli */

let cgPorte = null;    /* null = pas encore sonde ; 'demo' | 'pro' | 'libre' */
/* ---- ET LA PORTE RETENUE PEUT ETRE LA MAUVAISE ----
 * Releve du serveur, 10 septembre : `porte: "demo"`, et le releve de la source
 * dit 330 essais, ZERO reussite. La sonde avait retenu Demo, et les 330
 * lectures qui ont suivi sont toutes tombees, chacune se rabattant sur l'acces
 * libre. Pire : l'alerte qui devait prevenir ne se declenche que sur
 * `porte === 'libre'` — une porte retenue et fausse ne disait donc RIEN, et la
 * cle payee ne servait a rien pendant des jours sans que rien ne le signale.
 *
 * Deux causes, toutes deux corrigees ici :
 *
 *   1. L'ORDRE. Demo etait sonde en premier. L'acces demo est celui que tout le
 *      monde partage : il rend des 429 en permanence, et le 429 etait accepte
 *      comme une preuve que la cle est bonne. Une cle PRO envoyee a la porte
 *      demo s'y fait refuser a chaque lecture — mais la sonde, elle, avait deja
 *      verrouille. On sonde donc PRO d'abord, et surtout on n'accepte un 429
 *      que si AUCUNE porte n'a repondu franchement oui : un vrai 200 l'emporte
 *      toujours sur un « bonne cle, trop vite ».
 *
 *   2. LE VERROU. `cgPorte` etait fixe pour la vie du processus. Une porte qui
 *      echoue a chaque lecture doit etre resondee, pas gardee jusqu'au prochain
 *      deploiement. Cinq echecs d'affilee et dix minutes de recul suffisent :
 *      assez pour ne pas resonder a chaque hoquet, assez peu pour ne pas perdre
 *      une journee.
 * ==================================================================== */
const CG_RESONDE_ECHECS = 5;          /* echecs d'affilee avant de resonder */
const CG_RESONDE_MS = 10 * 60e3;      /* et jamais deux sondes plus rapprochees */
let cgEchecs = 0;
let cgSondeT = 0;
function cleCoingecko() { return (process.env.COINGECKO_API_KEY || '').trim(); }

async function sondeCoingecko() {
  const cle = cleCoingecko();
  if (!cle) { cgPorte = 'libre'; return cgPorte; }
  cgSondeT = Date.now();
  cgEchecs = 0;
  /* PRO d'abord : une cle demo s'y fait refuser proprement (401) et on passe a
     la suivante, alors qu'une cle pro envoyee a la porte demo peut y recevoir
     un 429 partage et verrouiller la mauvaise porte. */
  let quota = null;   /* une porte qui a repondu 429 : gardee en repli seulement */
  for (const [porte, base, entete] of [['pro', CG_PRO, 'x-cg-pro-api-key'],
                                       ['demo', CG_DEMO, 'x-cg-demo-api-key']]) {
    try {
      const r = await fetch(base + '/new_pools?page=1',
        { headers: Object.assign({}, ENTETES, { [entete]: cle }), signal: AbortSignal.timeout(12000) });
      if (r.ok) {
        cgPorte = porte;
        console.log('[ai] cle CoinGecko acceptee en ' + porte.toUpperCase()
          + ' — les lectures GeckoTerminal passent par ' + base);
        return cgPorte;
      }
      /* ---- UN 429 N'EST PAS UN REFUS, MAIS CE N'EST PAS UNE PREUVE ----
       * Il veut dire « la cle est bonne et on va trop vite » — ou bien qu'on
       * partage une file avec la terre entiere, ce qui est exactement le cas de
       * l'acces demo. On le garde donc en repli, jamais comme un choix : si
       * l'autre porte repond franchement oui, c'est elle qu'on prend. */
      if (r.status === 429 && !quota) quota = [porte, base];
    } catch (e) { /* on essaie l'autre porte */ }
  }
  if (quota) {
    cgPorte = quota[0];
    console.log('[ai] cle CoinGecko retenue en ' + quota[0].toUpperCase()
      + ' sur un 429 (aucune porte n\'a repondu franchement oui) — lectures par ' + quota[1]
      + '. Elle sera resondee si les lectures echouent.');
    return cgPorte;
  }
  cgPorte = 'libre';
  console.warn('[ai] COINGECKO_API_KEY posee mais refusee en Demo comme en Pro — on continue sur '
    + 'l\'acces libre. Verifiez la cle sur coingecko.com/en/developers/dashboard.');
  return cgPorte;
}

/* Une lecture GeckoTerminal, par la meilleure porte disponible, avec repli. */
/* ---- LE BUDGET MENSUEL DE LA CLE COINGECKO (27 septembre 2026) ----
 * Releve du proprietaire, 27/09 ~14 h UTC : 94 712 credits utilises sur
 * 100 000 (plan mensuel, remis a zero le 1er, 300 appels/min), 5 288 restants
 * pour ~3,4 jours ; le plan au-dessus « ne sert a rien » — il faut faire avec.
 * La colonie consommait ~3 500 credits par jour, un mois entier et un peu plus.
 * Le releve des services du meme jour (pools, trades, bougies) montre des
 * lectures qui passent toutes par la cle quand elle est la.
 *
 * Donc : la cle ne sert que tant que la colonie est EN AVANCE sur le rythme du
 * mois (credits utilises < budget × part du mois ecoulee). En retard, la lecture
 * passe par l'acces libre — exactement le repli qui existe deja quand la cle
 * tombe (« la cle est un bonus, jamais une dependance ») : rien ne se perd, on
 * lit par la file commune. Le compteur est garde dans l'etat (redemarrage
 * compris) et repart a zero le 1er du mois.
 *
 * CG_CREDITS_MOIS (defaut 100 000 ; 0 = pas de budget). CG_CREDITS_UTILISES
 * « AAAA-MM:n » : les credits deja consommes ce mois-la avant le compteur (le
 * releve du tableau de bord CoinGecko), lu une fois pour ce mois seulement. */
const CG_CREDITS_MOIS = Math.max(0, parseInt(process.env.CG_CREDITS_MOIS || '100000', 10) || 0);
function moisUtc(t) { return new Date(t).toISOString().slice(0, 7); }
function partDuMois(t) {
  const d = new Date(t), debut = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1), fin = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  return (t - debut) / (fin - debut);
}
function creditsCg(t) {
  const now = t || Date.now(), m = moisUtc(now);
  if (!E.cgCredits || E.cgCredits.mois !== m) {
    const releve = String(process.env.CG_CREDITS_UTILISES || '').match(/^(\d{4}-\d{2}):(\d+)$/);
    E.cgCredits = { mois: m, n: releve && releve[1] === m ? parseInt(releve[2], 10) : 0, horsBudget: 0 };
  }
  return E.cgCredits;
}
function cleDansLeBudget(t) {
  if (!CG_CREDITS_MOIS) return true;
  const now = t || Date.now();
  return creditsCg(now).n < CG_CREDITS_MOIS * partDuMois(now);
}
function budgetCg() {
  const now = Date.now(), c = creditsCg(now);
  return { mois: c.mois, utilises: c.n, budgetMois: CG_CREDITS_MOIS || null,
           permisAMaintenant: CG_CREDITS_MOIS ? Math.floor(CG_CREDITS_MOIS * partDuMois(now)) : null,
           dansLeBudget: cleDansLeBudget(now), luesSansLaCle: c.horsBudget };
}
async function jsonGT(chemin) {
  if (cgPorte === null) await sondeCoingecko();
  const cle = cleCoingecko();
  if (cle && cgPorte !== 'libre' && !cleDansLeBudget()) { creditsCg().horsBudget++; compte('cgHorsBudget'); }
  else if (cle && cgPorte !== 'libre') {
    const base = cgPorte === 'pro' ? CG_PRO : CG_DEMO;
    const entete = cgPorte === 'pro' ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key';
    try {
      const r = await json(base + chemin, { headers: Object.assign({}, ENTETES, { [entete]: cle }) });
      /* Une reussite se compte AUSSI : sans elle, le releve de la source ne
         pouvait afficher que des echecs, et « 0 reussite » ne voulait rien
         dire — on ne savait pas si la porte servait ou pas. */
      noteService('coingecko', true);
      cgEchecs = 0;
      creditsCg().n++;
      return r;
    } catch (e) {
      /* Quota atteint ou cle revoquee en pleine journee : on ne perd pas la
         lecture pour autant. On le NOTE, et on repasse par l'acces libre. */
      noteService('coingecko', false, String(e.message || e).slice(0, 40));
      /* Et si la porte retenue echoue a la chaine, c'est qu'elle est la
         mauvaise : on la resonde au lieu d'y insister jusqu'au redeploiement. */
      cgEchecs++;
      if (cgEchecs >= CG_RESONDE_ECHECS && Date.now() - cgSondeT >= CG_RESONDE_MS) {
        console.warn('[ai] porte CoinGecko ' + String(cgPorte).toUpperCase() + ' : '
          + cgEchecs + ' echecs d affilee — on resonde.');
        cgPorte = null;
      }
      return json(GT_LIBRE + chemin, { headers: ENTETES });
    }
  }
  return json(GT_LIBRE + chemin, { headers: ENTETES });
}
const ENTETES = { Accept: 'application/json;version=20230302' };
/* ---- DEUX NOEUDS, PARCE QU'UN SEUL COUPE ----
 * Le noeud officiel refuse apres quelques lectures a la file : quatre sur six,
 * mesure. Un second noeud public a ete cherche et trouve — dRPC sert bien la
 * chaine 4663, sans cle. Il a une limite a lui : dix mille blocs par
 * `eth_getLogs`, soit dix-sept minutes de cette chaine. Nos jetons ont une a
 * six minutes, donc il couvre le cas courant ; au-dela il n'est simplement pas
 * candidat, et on le dit plutot que de lui envoyer une demande qu'il refusera.
 *
 * L'espacement est tenu PAR NOEUD : c'est ce qui double reellement le debit,
 * et non le fait d'avoir une adresse de plus dans une liste. */
const RPC_RH = 'https://rpc.mainnet.chain.robinhood.com';
/* ---- LE SECOND NOEUD SE CHOISIT PAR L'ENVIRONNEMENT ----
 * MIS A JOUR LE 27 SEPTEMBRE 2026 (sonde du 27/09 00:35 UTC, depuis un
 * conteneur, pas depuis Railway) : le noeud public `robinhood.drpc.org` SERT
 * maintenant la chaine 4663 — eth_chainId 0x1237, eth_blockNumber 20/20 a la
 * file et 20/20 simultanes, eth_getCode et eth_call repondent. Mais
 * eth_getLogs passe sur 101 blocs et est refuse des 200, avec « ranges over
 * 10000 blocks are not supported on free plan » : la vraie limite est entre
 * 101 et 200 blocs (10 a 20 s de chaine), inutilisable pour compter des
 * porteurs. Et le motif `/over (\d+) blocks/` de `rpc` lui apprendrait une
 * limite FAUSSE de 10 000. Sans consequence tant qu'il est hors rotation
 * (RPC_SECOURS pose : Alchemy passe devant) ; a revoir avant de le remettre.
 * Ce qui suit est l'histoire, datee :
 * dRPC ne servait pas la chaine 4663 : 100 % de refus, avec ou sans cle, sur
 * eth_getLogs, eth_call et eth_blockNumber. Le nœud officiel restait seul et
 * son budget s'epuisait — Warden et Whale rendaient « inconnu » sur 843
 * jetons sur 859. `RPC_SECOURS` recoit l'adresse d'un fournisseur qui sert
 * la chaine (Alchemy, QuickNode…), `RPC_SECOURS_PLAGE` la plus grande
 * fenetre de blocs qu'il accepte sur eth_getLogs. Sans rien, dRPC reste
 * l'adresse par defaut, et la colonie apprend toute seule a ne plus l'appeler. */
const RPC_SECOURS = (process.env.RPC_SECOURS || '').trim() || 'https://robinhood.drpc.org';
const SECOURS_POSE = !!(process.env.RPC_SECOURS || '').trim();
/* ---- LA PLAGE SE MESURE, ELLE NE SE SUPPOSE PAS ----
 * Alchemy en forfait gratuit borne eth_getLogs a dix blocs, en forfait
 * paye a bien plus — et il le DIT dans son refus (« up to a 10 block
 * range », « up to a 2K block range »). On part donc large, et le noeud
 * apprend sa vraie limite au premier refus, en une lecture. Partir bas
 * (2 000) aurait laisse un forfait paye a 2 000 pour toujours : la limite
 * apprise ne fait que descendre. Un chiffre pose dans l'environnement
 * l'emporte toujours. */
const RPC_SECOURS_PLAGE = Math.max(100, parseInt(process.env.RPC_SECOURS_PLAGE
  || (/alchemy\.com/i.test(RPC_SECOURS) ? '200000' : '10000'), 10) || 10000);
/* Le nom qu'on lui donne dans la vue et les alertes : « dRPC » quand c'est
   dRPC, sinon l'hote de l'adresse posee — sans la cle, qui est dedans. */
const SECOURS_NOM = (function () {
  if (!(process.env.RPC_SECOURS || '').trim()) return 'public dRPC node';
  try { return 'RPC_SECOURS node (' + new URL(RPC_SECOURS).hostname + ')'; }
  catch (e) { return 'RPC_SECOURS node'; }
})();
/* Ce qu'il faut poser, dit une fois et au meme endroit dans chaque alerte qui
   en a besoin : le site, le chemin dans le site, la variable, le
   redeploiement. Pas dRPC : la colonie a mesure qu'il ne sert pas la chaine
   4663, avec ou sans cle. */
const RPC_SECOURS_COMMENT = 'What to supply: a dedicated node for chain 4663 in RPC_SECOURS. '
  + 'Alchemy serves it on a free tier: dashboard.alchemy.com → Create app → network « Robinhood » '
  + '→ copy the HTTPS URL (https://robinhood-mainnet.g.alchemy.com/v2/<key>) into RPC_SECOURS in '
  + 'the Railway variables, then redeploy — a variable set after the last deployment is not seen '
  + 'by the running process.';
const RPC_SECOURS_PLUS = 'The only lever left is throughput on that node: a higher compute-unit '
  + 'plan on its dashboard' + (/alchemy/i.test(process.env.RPC_SECOURS || '')
    ? ' (dashboard.alchemy.com → Apps → this app → Usage)' : '')
  + ', or a second provider that serves chain 4663 (QuickNode, Dwellir) in RPC_SECOURS.';
const SUJET_TRANSFERT = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const ZERO = '0x0000000000000000000000000000000000000000';
const MORT = '0x000000000000000000000000000000000000dead';

const DEPART = 1000;            /* la tresorerie papier de depart */
const MISE = 50;                /* ce qu'une position engage */
const TENUE_DEFAUT_MIN = 20;    /* et ce que le Closer tient, avant d'apprendre */
const AGE_MAX_MIN = 360;        /* au-dela, ce n'est plus un jeton neuf */
/* ==========================================================================
 * LE SEUL VERROU QUI N'AVAIT JAMAIS ETE JUGE
 *
 * Toutes les regles d'achat de cette colonie se mesurent : chaque jeton refuse
 * laisse une ombre, l'ombre atteint son echeance, et l'audit dit ce que le refus
 * a coute ou protege. Toutes, sauf UNE. Le plafond d'age filtre la liste AVANT
 * que quoi que ce soit ne soit examine : pas d'ombre, pas de ligne d'audit, pas
 * de chiffre. Six heures etaient un choix, et ce choix n'a jamais rendu de
 * comptes.
 *
 * On admet donc un petit nombre de jetons plus vieux par tour, EN OBSERVATION
 * SEULE. Trois garanties, et elles sont ce qui rend la chose acceptable :
 *
 *   1. ILS NE PEUVENT PAS ETRE ACHETES. Le Scout les refuse en premier, avant
 *      tout le reste : `refus` est pose, donc `ouvre()` n'est jamais atteint.
 *      Ce n'est pas une intention, c'est le chemin du code.
 *
 *   2. ILS NE COUTENT RIEN. Un refus du Scout est gratuit — il se prononce sur
 *      les seuls chiffres du flux — donc ils ne prennent aucune des places
 *      payantes du tour. Ils passent en QUEUE de liste : le neuf est servi
 *      d'abord, et le budget du tour est deja consomme quand ils arrivent.
 *
 *   3. ILS N'APPRENNENT RIEN AUX AGENTS. Leur ombre porte `hors: true`. Elle
 *      nourrit l'audit des refus — c'est tout l'objet — mais ni les courbes de
 *      traits, ni la memoire des agents, ni la base. Un jeton etabli n'a pas les
 *      memes ressorts qu'un jeton d'une heure ; le laisser deteindre sur ce que
 *      les agents apprennent serait exactement le defaut que le plafond
 *      empechait.
 *
 * Dans quelques jours, l'audit dira « too old » avec sa part de montees, a cote
 * des autres refus, et le plafond sera une regle comme les autres : discutable
 * sur des chiffres. On ne change RIEN a six heures d'ici la.
 * ======================================================================== */
const OBS_PAR_TOUR = Math.max(0, nEnv('OBS_VIEUX_PAR_TOUR', 6));
/* Et pas n'importe quel vieux : au-dela d'un jour, ce n'est plus le meme sujet.
   La question est « six heures, est-ce trop tot ? », pas « faut-il acheter des
   jetons d'une semaine ? ». */
const OBS_AGE_MAX_MIN = Math.max(AGE_MAX_MIN, nEnv('OBS_VIEUX_AGE_MAX', 1440));
const SEUIL = 55;               /* la note qu'il faut atteindre pour entrer */
/* ---- COMBIEN DE POSITIONS A LA FOIS ----
 * Six, c'etait une prudence de trop : la vraie borne est celle du Banquier —
 * trente pour cent de la caisse engages au total — et a trois pour cent la
 * mise, elle en autorise dix. Six faisait donc taire le Banquier sans le dire,
 * et deux constantes qui se limitent l'une l'autre en silence finissent
 * toujours par cacher laquelle des deux decide vraiment.
 * On les accorde : dix ici, et le Banquier reste le seul juge du montant. */
const POSITIONS_MAX = 10;
const CADENCE_MS = 150000;      /* un tour toutes les deux minutes et demie */

/* Le temps de bloc, MESURE sur la chaine : 0,101 s. Un chiffre commente est un
   chiffre qu'on croit sur parole ; celui-la a ete releve. */
const BLOC_SECONDES = 0.101;
const BLOCS_HEURE = Math.round(3600 / BLOC_SECONDES);
const BLOCS_PLAFOND = 200000;   /* la plage que le noeud accepte, verifiee */

const TTL_GOPLUS = 6 * 3600e3, TTL_OHLCV = 30 * 60e3, TTL_DEX = 10 * 60e3, TTL_CHAINE = 10 * 60e3;
/* ==========================================================================
 * UN SILENCE DE GOPLUS N'EST PAS UNE REPONSE DE SIX HEURES
 *
 * Releve du 4 septembre : le Warden aveugle sur 49 jetons sur 53 dans la
 * journee, cle posee et acceptee. L'alerte disait « structurel : GoPlus
 * n'indexe pas un jeton de quelques minutes ». Vrai a la premiere lecture —
 * mais cette lecture vide etait GARDEE SIX HEURES, comme une vraie reponse.
 * Le jeton repassait a vingt minutes, a une heure, par la reprise par l'age
 * et la surveillance : le Warden relisait le cache, toujours vide, et restait
 * aveugle sur un contrat que GoPlus connaissait depuis longtemps. Le trou
 * n'etait pas chez GoPlus, il etait dans notre cache.
 *
 * Un silence est donc garde huit minutes : assez pour ne pas repayer l'appel
 * dans le meme tour, pas plus. La reponse suivante, quand elle vient, est
 * gardee six heures comme avant.
 * ======================================================================== */
const TTL_GOPLUS_MUET = 8 * 60e3;
const TTL_TRADES = 8 * 60e3;   /* les trades vieillissent vite : c'est tout leur interet */

/* ---- CE QUE LE BANQUIER NE PEUT PAS APPRENDRE A DESSERRER ----
 * Il choisit sa methode de mise, et il en change quand ses relevés le disent.
 * Mais ces quatre bornes-la sont dans le code. Un systeme qui peut apprendre
 * a miser toute la caisse sur un coup l'apprend toujours, et exactement une
 * fois — le releve d'apres ne sert plus a personne. */
const MISE_MIN = 10;            /* en dessous, le resultat ne mesure rien */
const MISE_PART_MAX = 0.08;     /* jamais plus de 8 % de la caisse sur un jeton */
const EXPO_PART_MAX = 0.30;     /* ni plus de 30 % engages en meme temps */
const PLANCHER = 100;           /* sous ce niveau, la colonie s'arrete d'ouvrir */

/* ---- LA SURVEILLANCE ----
 * « Je vois qu'il scanne souvent le même. S'il a déjà scanné, ça sert à rien
 *   de l'analyser en boucle ; peut-être le mettre dans une case surveillance
 *   s'il a un potentiel. »
 * Exact, et ca coutait cher : les memes six jetons repassaient l'analyse
 * complete a chaque tour — trois appels reseau chacun — pendant que des
 * jetons jamais vus attendaient leur tour. Un jeton deja juge n'est repris
 * que si un signal GRATUIT (ceux du flux des pools, qu'on lit de toute facon)
 * a bouge pour de bon, ou apres un long moment. */
const SURV_MIN_MS = 40 * 60e3;  /* au plus tot, quarante minutes apres le dernier examen */
const SURV_LIQ = 1.25;          /* ou si la liquidite a pris 25 % */
const SURV_PRIX = 1.10;         /* ou si le prix a pris 10 % */
/* ---- COMBIEN DE JETONS LA COLONIE SE RAPPELLE ----
 * DEMANDE : « une memoire plus grande ». Trois cents, c'etait quarante-cinq
 * minutes de flux : la colonie voit environ quatre cents jetons a l'heure. Un
 * jeton juge il y a une heure etait donc deja oublie, et rejuge de zero —
 * elle repayait des appels pour reapprendre ce qu'elle savait, et ne pouvait
 * rien comparer d'un jour a l'autre.
 * Le cout est de la memoire vive et du disque, pas des appels : une entree
 * pese quelques dizaines d'octets, et deux mille tiennent largement. Reglable,
 * parce que le volume du flux, lui, n'est pas une constante. */
const SURV_MAX = nEnv('SURV_MAX', 2000);
/* Les examens PAYANTS par tour — ceux qui coutent des appels. Vingt au lieu de
   dix depuis que les appels qui ne peuvent pas repondre ne sont plus payes. */
/* Trente places quand un noeud a nous prend le trafic, vingt sur le public
   seul. Un chiffre pose dans l'environnement l'emporte. */
const EXAMENS_TOUR = Math.max(5, Math.round(nEnv('EXAMENS_TOUR', SECOURS_POSE ? 30 : 20)));
/* Reconnaitre le refus « trop jeune » ailleurs sans relire la phrase : elle
   changera. Pose ici, avec les autres constantes, parce que l'oubli des vieux
   connus s'en sert et qu'il vit tout en haut du fichier. */
/* ---- LE REPORT POUR AGE, DANS LES DEUX VOCABULAIRES ----
 * Ce motif ne decore rien : c'est lui qui distingue un jeton MIS DE COTE
 * d'un jeton refuse. Il decide de trois choses — la reprise par l'age, la
 * part des refus que l'alerte annonce, et le fait qu'un jeune ne compte pas
 * comme un blocage. Ecrit en francais seul, il a cesse de reconnaitre ses
 * propres refus le jour ou le veto est passe a l'anglais : les jeunes
 * n'etaient plus repris, et l'alerte les comptait comme des refus fermes.
 * Les deux formes restent donc reconnues — un etat relu d'avant la bascule
 * porte encore l'ancienne. */
const REFUS_AGE = /^(?:too young|trop jeune)/;

const ECHANTILLON_ORDRE = 25;   /* en dessous, un taux de refus est du bruit */
const REPOS_ORDRE_TOURS = 8;    /* et on ne rechange pas d'avis toutes les deux minutes */
const VARIANCE_MIN_OBS = 14;    /* en dessous, une variance ne veut rien dire */
const ECART_TYPE_BRUIT = 26;    /* au-dela, la case ne predit rien : elle est mal coupee */
const ENFANTS_MAX = 6;          /* la colonie peut grandir, pas exploser */

/* ==========================================================================
 * LES SERVICES
 *
 * Chacun porte son cout en appels reseau. C'est ce cout qui rend l'ordre des
 * gardes mesurable : un garde qui refuse la moitie des jetons pour un seul
 * appel fait economiser tous les appels des gardes qui le suivent.
 * `cout: 0` veut dire « on l'a deja, il vient du flux des pools ».
 * ======================================================================== */
const SERVICES = {
  pools:   { nom: 'GeckoTerminal · new pools', cout: 0, quoi: 'age, liquidity, cap, buys and sells' },
  profils: { nom: 'DexScreener · recent profiles', cout: 0, quoi: 'new tokens whose profile someone filled in' },
  boosts:  { nom: 'DexScreener · boosted tokens', cout: 0, quoi: 'tokens someone paid to promote' },
  boostsTop: { nom: 'DexScreener · top boosted', cout: 0,
             quoi: 'the most promoted tokens — older by construction, watched but never bought' },
  pons:    { nom: 'pons · graduations', cout: 0,
             quoi: 'tokens that raised their WETH threshold on the pons launchpad, and who launched them' },
  secretpad: { nom: 'Secretpad · launcher contract', cout: 1,
             quoi: 'tokens the Secretpad launcher put straight on Uniswap v4, read in the blocks, and who launched them' },
  hood:    { nom: 'hood.fun · board', cout: 0,
             quoi: 'tokens on the hood.fun curve, the ones that graduated to Uniswap, and who created them' },
  chaine:  { nom: 'Chain 4663 · official node', cout: 1, quoi: 'who holds what, by adding up transfers' },
  chaine2: { nom: 'Chain 4663 · ' + SECOURS_NOM, cout: 1,
             quoi: 'the same, as backup when the official one saturates (' + RPC_SECOURS_PLAGE.toLocaleString('en-US') + ' blocks max)' },
  chaineCle: { nom: 'Chain 4663 · our own dRPC node', cout: 1,
               quoi: 'the same, but on throughput that belongs to us instead of being shared' },
  goplus:  { nom: 'GoPlus · contract safety', cout: 1, quoi: 'honeypot, taxes, owner powers' },
  octets:  { nom: 'Chain 4663 · contract bytecode', cout: 1,
             quoi: 'the functions the contract exposes: mint, blacklist, pause, fee setters' },
  trades:  { nom: 'GeckoTerminal · trades one by one', cout: 1, quoi: 'which wallets are buying, and for how much' },
  dex:     { nom: 'DexScreener · second opinion', cout: 1, quoi: 'a second price, the other pools, the socials' },
  ohlcv:   { nom: 'GeckoTerminal · candles', cout: 1, quoi: 'the volatility actually observed' },
  goplusCle: { nom: 'GoPlus · access token', cout: 0,
               quoi: 'key and secret exchanged for a token, for a higher rate limit' },
  coingecko: { nom: 'CoinGecko · GeckoTerminal key', cout: 0,
               quoi: 'the same reads, but through our own door instead of the shared queue' },
  conseil: { nom: 'Anthropic · Claude Haiku', cout: 1,
             quoi: 'a view on borderline cases, capped at 8 points and never on a veto' },
  telegram: { nom: 'Telegram · watched channels', cout: 0,
             quoi: 'contract addresses posted in the public preview of ' + (tgCanal.CANAUX.join(', ') || 'no channel')
                 + ' — proposed only, judged on paper like any other source' },
};

/* ---- CE QUI A ETE ESSAYE ET QUI NE MARCHE PAS ----
 * Nomme, avec la raison mesuree. Une source absente sans explication laisse
 * croire qu'on n'y a pas pense ; celles-ci ont ete essayees, et le releve est
 * la. Elles restent ici pour qu'on ne les re-essaie pas tous les six mois en
 * croyant avoir trouve une idee neuve. */
const HORS_SERVICE = {
  gmgn: 'GMGN — 403 Cloudflare, on ethereum too: that is anti-bot protection, not an absence '
      + 'of chain 4663. It would take a browser, so not from the server.',
  blockscout: 'Blockscout robinhood — Cloudflare challenge on the API as on the pages.',
  honeypotis: 'honeypot.is — does not know chain 4663 (no simulation possible).',
};

/* ==========================================================================
 * LES TRAITS : LE CATALOGUE, ET CE QUE CHACUN COUTE
 *
 * Un trait, c'est une CASE — pas une valeur. Un contrat precis ne s'apprend
 * pas : il n'y en a qu'un, on ne le reverra jamais. Une tranche de liquidite,
 * une pression acheteuse, une volatilite : on les revoit cent fois, et c'est
 * la seule chose dont une moyenne veuille dire quelque chose.
 *
 * Chaque trait declare le service dont il a besoin. C'est ce qui rend les
 * lectures paresseuses possibles : on ne paie un appel que si un agent qui
 * doit encore parler en a besoin. Et un « ? » est une case a part entiere —
 * la colonie apprendra ce que valent les jetons sur lesquels on ne savait
 * rien, et c'est peut-etre la lecon la plus utile.
 * ======================================================================== */
/* Decouper une valeur continue en cases nommees. C'est l'outil de base de
   tout ce fichier : on n'apprend pas d'un nombre, on apprend d'une case. */
function tranche(v, seuils, noms) {
  for (let i = 0; i < seuils.length; i++) if (v < seuils[i]) return noms[i];
  return noms[noms.length - 1];
}
const rapport = (a, b) => (b > 0 ? a / b : (a > 0 ? 99 : 1));

const TRAITS = {
  /* --- gratuits : ils viennent du flux des pools, deja lu --- */
  age:    { besoin: null, f: (t) => t.minutes === null ? 'age ?' : t.minutes < 10 ? 'ne de <10 min'
              : t.minutes < 30 ? '10-30 min' : t.minutes < 120 ? '30 min-2 h' : '2-6 h' },
  liq:    { besoin: null, f: (t) => tranche(t.liq || 0, [1e3, 5e3, 25e3, 1e5],
              ['liq<1k', 'liq 1-5k', 'liq 5-25k', 'liq 25-100k', 'liq>100k']) },
  /* ---- LA CAPITALISATION, EN TRANCHES QUI REPONDENT A LA QUESTION POSEE ----
   * « Les meilleures capitalisations, c'est entre 10k et 30k. Apres une courbe
   *   de lancement ca pique a 40k et ca corrige a 20k, et nous on achete a 40k. »
   * Les tranches etaient <50k · 50-500k · 0,5-5M · >5M : tout ce qu'on achete
   * tombait dans la premiere, et l'instrument ne distinguait pas 10k de 45k.
   * Il ne pouvait ni confirmer ni infirmer. Trois tranches sous 50k, donc, et
   * une de plus sous 500k — les anciennes cases gardent leurs observations en
   * memoire, mais ne sont plus alimentees : ce trait repart de zero, et c'est
   * le prix d'une question qu'on n'avait pas posee assez fin. */
  mc:     { besoin: null, f: (t) => tranche(t.mc || 0, [1e4, 2.5e4, 5e4, 1e5, 5e5, 5e6],
              ['mc <10k', 'mc 10-25k', 'mc 25-50k', 'mc 50-100k', 'mc 100-500k', 'mc 0,5-5M', 'mc >5M']) },
  elan:   { besoin: null, f: (t) => tranche(t.ch_m5 || 0, [-5, 0, 5, 20],
              ['5m <-5%', '5m -5-0%', '5m 0-5%', '5m 5-20%', '5m >20%']) },
  press:  { besoin: null, f: (t) => { const h = (t.tx || {}).h1 || {};
              return tranche(rapport(h.buys || 0, h.sells || 0), [0.8, 1.05, 1.5],
                ['vendeurs devant', 'equilibre', 'acheteurs devant', 'achats massifs']); } },
  uniq:   { besoin: null, f: (t) => { const h = (t.tx || {}).h1 || {};
              return tranche((h.buyers || 0) + (h.sellers || 0), [20, 100, 500],
                ['<20 traders/h', '20-100/h', '100-500/h', '>500/h']); } },
  accel:  { besoin: null, f: (t) => { const v = t.vol || {};
              return tranche(rapport(v.h1 || 0, (v.h6 || 0) / 6), [0.6, 1.2, 3],
                ['ca retombe', 'stable', 'ca accelere', 'explosion']); } },
  /* ---- D'OU IL VIENT ----
   * Trois flux ramenent des jetons, et ils ne ramenent pas les memes. Savoir
   * lequel a paye est une lecon que la colonie ne pouvait pas apprendre tant
   * qu'elle n'avait qu'une seule source. */
  origine: { besoin: null, f: (t) => 'trouve par ' + (t.origine || 'pools') },
  /* ---- LE LAUNCHPAD PONS ----
   * « Il faudrait pouvoir analyser les sorties de cette plateforme, je pense
   *   qu'on peut réussir à trouver des pépites Robinhood. »
   * Sur pons, un jeton nait sur une courbe et ne sort sur Uniswap qu'en
   * « graduant » : quand assez de WETH a ete mis en face (4,2 ETH par defaut).
   * Mesure le 5 septembre : 8 600 lancements par jour, 116 graduations —
   * 1,3 %. La graduation est un filtre a argent reel, pas a mots. Et le
   * lanceur a une histoire : combien de ses lancements ont gradue. Tout ca
   * vient du catalogue public de pons, gratuit, et devient des cases dont les
   * agents apprennent ce qu'elles valent — pas des regles ecrites a la main. */
  pons:    { besoin: null, f: (t) => t.pons ? 'pons graduate' : 'not from pons' },
  ponsGradAge: { besoin: null, f: (t) => { if (!t.pons) return 'not from pons';
              const m = (Date.now() - (t.pons.gradue || 0)) / 60000;
              return m < 15 ? 'graduated <15 min ago' : m < 60 ? 'graduated 15-60 min ago' : m < 360 ? 'graduated 1-6 h ago' : 'graduated >6 h ago'; } },
  ponsVitesse: { besoin: null, f: (t) => { if (!t.pons || !t.pons.lance) return 'not from pons';
              const m = ((t.pons.gradue || 0) - t.pons.lance) / 60000;
              return m < 30 ? 'graduated in <30 min' : m < 360 ? 'graduated in 30 min-6 h' : 'graduated in >6 h'; } },
  ponsDep: { besoin: null, f: (t) => { if (!t.pons) return 'not from pons';
              const g = t.pons.depGradues || 1;
              return g <= 1 ? 'launcher: first graduation' : g <= 3 ? 'launcher: 2-3 graduations' : 'launcher: 4+ graduations'; } },
  ponsInit: { besoin: null, f: (t) => { if (!t.pons) return 'not from pons';
              const e = t.pons.initialBuy || 0;
              return e <= 0 ? 'launcher bought nothing' : e < 0.05 ? 'launcher bought <0.05 ETH' : e < 0.5 ? 'launcher bought 0.05-0.5 ETH' : 'launcher bought >0.5 ETH'; } },
  /* ---- LES AUTRES LAUNCHPADS ----
   * « hood.fun, rain.fun, Robinpad, Secretpad : il faudrait pouvoir aussi
   *   surveiller cela, on aura beaucoup plus de choix comme ca. »
   *
   * Mesure le 5 septembre, sur la chaine et sur leurs sites, avant d'ecrire
   * une ligne :
   *   Secretpad  un contrat lanceur (0x0000ffff…) qui pose le jeton DIRECTEMENT
   *              sur Uniswap v4, pas de courbe : 258 jetons en 24 h. Le site
   *              n'a pas d'API — il relit la chaine ; on fait pareil.
   *   hood.fun   une courbe puis Uniswap, comme pons, et un tableau public
   *              (/api/board) : 384 jetons depuis juillet, 12 crees en 24 h,
   *              QUATRE gradues en tout, zero en sept jours.
   *   rain.fun   API « suspended », factory 0xE67B… sans un seul evenement
   *              en trente jours : mort.
   *   Robinpad   trois sites homonymes ; robinpad.xyz (agents IA) : contrat
   *              muet trente jours ; rpad.fun : des ventes IDO, derniere il y
   *              a dix-sept jours ; robinpad.fi : repond 402. Rien a lire.
   *
   * Ce que ces launchpads AJOUTENT n'est pas des jetons — tout ce qu'ils
   * posent sur Uniswap, le flux des pools le voit deja — c'est d'ou vient le
   * jeton et qui l'a lance. Deux cases, gratuites, que les agents jugent. */
  pad:     { besoin: null, f: (t) => t.pons ? 'pons graduate'
              : !t.pad ? 'not from a launchpad'
              : t.pad.hood ? 'hood.fun graduate' : 'secretpad launch' },
  padDep:  { besoin: null, f: (t) => { if (!t.pad) return 'no launchpad record';
              const n = t.pad.lances;
              if (!(n >= 1)) return 'launcher unknown';
              return n <= 1 ? 'launcher: first launch' : n <= 3 ? 'launcher: 2-3 launches' : 'launcher: 4+ launches'; } },
  /* Ce que le Conseiller a repondu devient une case comme une autre. C'est ce
     qui fait qu'il REPOND de ses avis : si « favorable » finit mal, la case le
     dit, et son influence se reduit d'elle-meme. */
  avis:    { besoin: null, f: (t) => t.conseil ? 'conseiller ' + t.conseil.avis
                                               : 'conseiller non consulte' },
  /* Ce que l'epreuve de vente a rendu. « Non testable » est une case a part
     entiere : elle vaut ce qu'elle vaut, et la colonie l'apprendra. */
  cobaye:  { besoin: null, f: (t) => !t.epreuve ? 'sortie non testee'
              : !t.epreuve.teste ? 'sortie non testable'
              : t.epreuve.passe ? 'sortie simulee OK' : 'sortie bloquee' },
  /* Qui tient la liquidite, et peut donc la retirer — voir `litLp`. Une case
     a part pour « pas de jeton de liquidite » : un pool v4 n'en a pas, et ce
     n'est ni bon ni mauvais tant que la colonie ne l'a pas mesure. */
  lp:      { besoin: null, f: (t) => !t.lp ? 'liquidite non lue'
              : !t.lp.vu ? 'pas de jeton de liquidite'
              : t.lp.brulee >= 95 ? 'liquidite brulee'
              : t.lp.brulee >= 50 ? 'liquidite a moitie brulee' : 'liquidite detenue' },

  /* --- un appel a GoPlus --- */
  taxe:   { besoin: 'goplus', f: (t) => { const g = t.g || {};
              return !g.taxeSue ? 'taxe inconnue' : (g.buyTax + g.sellTax) === 0 ? 'aucune taxe'
                : (g.buyTax + g.sellTax) <= 10 ? 'taxe <=10%' : 'taxe >10%'; } },
  /* ---- LE BYTECODE, QUAND GOPLUS SE TAIT ----
   * Releve du 8 septembre : GoPlus muet sur 414 jetons sur 437 — le Warden
   * ne lisait rien, ne refusait rien, et ses trois cases valaient
   * « inconnu » pour tout le monde. Le contrat, lui, est sur la chaine, et
   * son code dit quelles fonctions il expose : un `mint`, une liste noire,
   * une pause, un reglage de frais. On cherche les selecteurs de ces
   * fonctions dans le code (un PUSH4 suivi des quatre octets), une lecture
   * par jeton, gardee un jour. Ce n'est pas une preuve — un nom de fonction
   * n'est pas son corps — c'est une CASE, et les agents apprennent ce
   * qu'elle vaut, comme les autres. */
  octEmit:  { besoin: 'octets', f: (t) => { const o = t.octets; return !o || !o.vu ? 'code illisible' : o.mint ? 'code : peut emettre' : 'code : sans emission'; } },
  octListe: { besoin: 'octets', f: (t) => { const o = t.octets; return !o || !o.vu ? 'code illisible' : o.liste ? 'code : liste noire' : 'code : sans liste noire'; } },
  octPause: { besoin: 'octets', f: (t) => { const o = t.octets; return !o || !o.vu ? 'code illisible' : o.pause ? 'code : pausable' : 'code : sans pause'; } },
  octFrais: { besoin: 'octets', f: (t) => { const o = t.octets; return !o || !o.vu ? 'code illisible' : o.frais ? 'code : frais reglables' : 'code : frais fixes'; } },
  code:   { besoin: 'goplus', f: (t) => { const g = t.g || {};
              return !g.codeSu ? 'code inconnu' : (g.unverified ? 'code non verifie' : 'code verifie'); } },
  pouv:   { besoin: 'goplus', f: (t) => { const g = t.g || {};
              return !g.have ? 'pouvoirs ?' : (g.mintable && g.proxy) ? 'mint + proxy'
                : g.mintable ? 'emission possible' : g.proxy ? 'contrat proxy' : 'aucun pouvoir'; } },

  /* --- un appel a la chaine --- */
  top:    { besoin: 'chaine', f: (t) => { const c = t.chaine || {}, g = t.g || {};
              const v = (c.vu && c.top !== null && c.top !== undefined) ? c.top : (g.topSu ? g.top : null);
              if (c.personne) return 'personne ne garde';
              if (c.foule && v === null) return c.foule === 10000 ? 'foule >10k transferts' : 'foule : trop de transferts';
              return v === null ? 'concentration inconnue' : tranche(v, [5, 15, 30, 50],
                ['top <5%', 'top 5-15%', 'top 15-30%', 'top 30-50%', 'top >50%']); } },
  det:    { besoin: 'chaine', f: (t) => { const c = t.chaine || {}, g = t.g || {};
              if (c.foule && !g.detSue) return c.foule === 10000 ? 'foule >10k transferts' : 'foule : trop de transferts';
              if (c.vu && c.porteurs !== null && c.porteurs !== undefined)
                return tranche(c.porteurs, [10, 30, 100, 500],
                  ['<10 porteurs', '10-30', '30-100', '100-500', '>500 porteurs']);
              return g.detSue ? tranche(g.holders, [100, 1e3, 1e4],
                ['<100 det', '100-1k det', '1k-10k det', '>10k det']) : 'porteurs inconnus'; } },
  brule:  { besoin: 'chaine', f: (t) => { const c = t.chaine || {};
              return (c.vu && c.brule !== null && c.brule !== undefined)
                ? tranche(c.brule, [1, 50, 90], ['rien brule', '<50% brule', '50-90% brule', '>90% brule'])
                : 'brule inconnu'; } },

  /* --- un appel aux trades : ce que personne d'autre ne dit --- */
  flux:   { besoin: 'trades', f: (t) => { const x = t.trades || {};
              return !x.vu ? 'flux inconnu' : x.n < 4 ? 'trop peu de trades'
                : tranche(x.partDuPlusGros, [25, 50, 80],
                  ['volume reparti', 'un gros portefeuille', 'un portefeuille domine', 'un seul fait tout']); } },
  achUniq: { besoin: 'trades', f: (t) => { const x = t.trades || {};
              return !x.vu ? 'acheteurs ?' : tranche(x.acheteurs, [3, 8, 20],
                ['<3 acheteurs', '3-8 acheteurs', '8-20 acheteurs', '>20 acheteurs']); } },
  taille: { besoin: 'trades', f: (t) => { const x = t.trades || {};
              return !x.vu || !x.n ? 'tailles ?' : tranche(x.moyen, [20, 100, 500],
                ['tickets <$20', 'tickets $20-100', 'tickets $100-500', 'tickets >$500']); } },

  /* --- un appel a DexScreener --- */
  pools:  { besoin: 'dex', f: (t) => { const d = t.dex || {};
              return !d.vu ? 'pools ?' : tranche(d.pools, [2, 4], ['1 pool', '2-3 pools', '>=4 pools']); } },
  accord: { besoin: 'dex', f: (t) => t.ecart === null || t.ecart === undefined ? 'une seule source'
              : tranche(t.ecart, [0.5, 2, 6], ['prix concordants', 'ecart <2%', 'ecart 2-6%', 'ecart >6%']) },
  social: { besoin: 'dex', f: (t) => { const d = t.dex || {};
              return !d.vu ? 'reseaux ?' : tranche(d.socials, [1, 3], ['aucun reseau', '1-2 reseaux', '3+ reseaux']); } },

  /* --- un appel aux chandelles --- */
  vola:   { besoin: 'ohlcv', f: (t) => t.vola === null || t.vola === undefined ? 'vola ?'
              : tranche(t.vola, [2, 5, 12], ['calme', 'vola 2-5%', 'vola 5-12%', 'vola >12%']) },
};

/* ==========================================================================
 * LES CASES QUI NE DISENT RIEN DU JETON
 *
 * DEMANDE : « fais-les devenir beaucoup plus intelligents, avec une memoire
 * plus grande ».
 *
 * En regardant la memoire reelle avant d'y toucher, la premiere lecon des
 * agents n'etait pas une lecon. Le Warden, en tete :
 *
 *     « code inconnu »  n=488  moyenne +20,0  ecart 91,8
 *     « pouvoirs ? »    n=488  moyenne +20,0  ecart 91,8
 *
 * Deux lignes, les memes chiffres a la decimale pres. Et c'est normal : ses
 * trois traits — taxe, code, pouvoirs — sortent tous du MEME appel a GoPlus.
 * Quand GoPlus se tait, et il s'est tu 3 114 fois sur 3 237, les trois
 * repondent « inconnu » ensemble. Meme chose pour le Whale : concentration,
 * porteurs et brule viennent tous de la meme lecture de chaine.
 *
 * Deux fautes en decoulaient, et elles tiraient dans le meme sens :
 *
 *   1. UN SEUL fait — « on n'a pas pu lire » — etait compte TROIS fois dans
 *      la note. Trois cases tres observees, donc tres confiantes, qui ne sont
 *      qu'une seule et meme observation.
 *
 *   2. Elles RAPPORTAIENT des points. Leur moyenne est positive parce que
 *      c'est la moyenne generale de tout ce que la colonie regarde — pas une
 *      qualite du jeton. Un jeton illisible recoltait ainsi jusqu'a la moitie
 *      de la marge d'ajustement pour la seule raison qu'on n'avait rien pu
 *      lire sur lui.
 *
 * Or la regle est ecrite en tete de ce fichier depuis le debut : « INCONNU —
 * et l'inconnu ne rapporte jamais de points a un jeton. » Le code ne la
 * tenait pas. Il la tient maintenant : les cases non lues d'un agent sont
 * repliees en UNE (la mieux observee), et sa part est bornee a zero par le
 * haut. Elle peut retirer des points ; elle ne peut plus en donner.
 *
 * On continue de les APPRENDRE. « Ce que valent les jetons sur lesquels on ne
 * savait rien » reste une chose vraie et lisible, et elle est affichee. C'est
 * de la NOTE qu'elle sort, pas de la memoire.
 *
 * La liste est ecrite en toutes lettres plutot que devinee par un motif : ces
 * mots sont ceux qu'un humain lit a l'ecran, ils changeront, et un motif qui
 * cesse de correspondre echouerait en silence — exactement le genre de panne
 * que ce fichier evite. L'essai les recoupe avec la table des traits.
 * ======================================================================== */
const CASES_NON_LUES = new Set([
  'age ?',                 /* le flux n'a pas donne l'age du pool */
  'taxe inconnue', 'code inconnu', 'pouvoirs ?',        /* GoPlus s'est tu */
  'code illisible',                                     /* le noeud n'a pas rendu le bytecode */
  'concentration inconnue', 'porteurs inconnus', 'brule inconnu',  /* la chaine n'a pas repondu */
  'flux inconnu', 'acheteurs ?', 'tailles ?',           /* les trades n'ont pas ete lus */
  'pools ?', 'reseaux ?',                               /* DexScreener n'a pas repondu */
  'vola ?',                                             /* pas assez de chandelles */
  'conseiller non consulte',                            /* le budget d'appels etait epuise */
  'sortie non testee', 'sortie non testable',           /* l'epreuve n'a pas pu etre jouee */
]);
/* Une case croisee (« age ? × mc <50k ») n'est non lue que si TOUTES ses
   parts le sont : s'il reste une mesure vraie dedans, la case dit encore
   quelque chose du jeton, et la replier serait perdre cette mesure. */
function caseNonLue(v) {
  if (typeof v !== 'string' || !v) return false;
  const parts = v.split(' × ');
  for (const p of parts) if (!CASES_NON_LUES.has(p.trim())) return false;
  return true;
}

/* ---- UN TRAIT CROISE ----
 * C'est avec ca qu'un specialiste fait mieux que son parent. Quand « top
 * 15-30 % » rend tantot +40 %, tantot -30 %, la coupe est au mauvais endroit :
 * il n'y a pas UNE population la-dedans, il y en a deux. Les recouper par un
 * second trait les separe. */
function litTrait(spec, t) {
  if (Array.isArray(spec)) {
    const parts = spec.map((s) => (TRAITS[s] ? TRAITS[s].f(t) : '?'));
    return parts.join(' × ');
  }
  return TRAITS[spec] ? TRAITS[spec].f(t) : '?';
}
function nomTrait(spec) { return Array.isArray(spec) ? spec.join('×') : spec; }
function besoinsDuTrait(spec) {
  const l = Array.isArray(spec) ? spec : [spec];
  const out = [];
  for (const s of l) { const b = TRAITS[s] && TRAITS[s].besoin; if (b && out.indexOf(b) < 0) out.push(b); }
  return out;
}

/* ==========================================================================
 * LE ROSTER DE DEPART
 *
 * Sept agents, et la liste est une DONNEE : elle est gardee avec l'etat, elle
 * grandit, elle se reordonne. La page dessine autant de maisons qu'il y a
 * d'agents — c'est pour ca qu'aucun nombre n'est ecrit en dur nulle part.
 *
 * Les roles ne sont pas decoratifs. `garde` peut refuser, et son veto est
 * dans le code. `specialiste` ne refuse jamais : il affine un jugement. Un
 * agent engendre par la colonie est toujours un specialiste — voir la
 * frontiere, en tete de fichier.
 * ======================================================================== */
const ROSTER_DEPART = [
  { key: 'scout', nom: 'Scout', emoji: '🛰️', couleur: '#3d7bd6', role: 'source', ordre: 0,
    mission: 'Sweeps three feeds, and drops what is already empty on sight',
    traits: ['age', 'liq', 'origine', 'pons', 'ponsGradAge', 'ponsVitesse', 'ponsDep', 'ponsInit', 'pad', 'padDep'] },
  { key: 'warden', nom: 'Warden', emoji: '🛡️', couleur: '#9b6cf0', role: 'garde', ordre: 1,
    mission: 'Checks the contract: honeypot, taxes, owner powers',
    traits: ['taxe', 'code', 'pouv', 'octEmit', 'octListe', 'octPause', 'octFrais'] },
  { key: 'whale', nom: 'Whale-Watch', emoji: '🐋', couleur: '#e8552d', role: 'garde', ordre: 2,
    mission: 'Adds up transfers in the blocks: who holds, and how much',
    traits: ['top', 'det', 'brule'] },
  { key: 'whisper', nom: 'Whisper', emoji: '📡', couleur: '#1fb7a8', role: 'garde', ordre: 3,
    mission: 'Reads trades one by one: who is really buying, and for how much',
    traits: ['press', 'uniq', 'accel', 'flux', 'achUniq', 'taille'] },
  { key: 'oracle', nom: 'Oracle', emoji: '🔮', couleur: '#f2b21e', role: 'note', ordre: 4,
    mission: 'Scores, learns from every closed position, and decides',
    traits: ['mc', 'elan', 'vola', 'accord', 'social', 'pools'] },
  { key: 'conseiller', nom: 'Advisor', emoji: '🧠', couleur: '#b98cff', role: 'conseil', ordre: 5,
    mission: 'Gives a view on borderline cases, and answers for it like the rest',
    traits: ['avis'] },
  { key: 'cobaye', nom: 'Test Subject', emoji: '🧫', couleur: '#ff8f5a', role: 'epreuve', ordre: 5.5,
    mission: 'Just before buying: simulates the sale on chain, signing and spending nothing',
    traits: ['cobaye'] },
  { key: 'sentinelle', nom: 'Sentinel', emoji: '🔭', couleur: '#c9a227', role: 'veille', ordre: 6,
    mission: 'Watches every open position and cuts when the floor gives way',
    traits: ['derive', 'liq'] },
  { key: 'promoteur', nom: 'Extender', emoji: '⏳', couleur: '#7fb3ff', role: 'prolonge', ordre: 7,
    mission: 'Decides whether to let a rising position run, and learns from ITS choice',
    traits: ['gain', 'note', 'fois'] },
  { key: 'banquier', nom: 'Banker', emoji: '🏦', couleur: '#5ad1a0', role: 'banque', ordre: 8,
    mission: 'Sizes the stake from the current treasury, and learns which method pays',
    traits: ['methode', 'regime'] },
  { key: 'closer', nom: 'Closer', emoji: '💰', couleur: '#e83e8c', role: 'execution', ordre: 9,
    mission: 'Opens at the real price, holds the duration it learned, closes at the real price',
    traits: ['tenue'] },
  /* ---- LE VEILLEUR ----
   * « Il faudrait que les positions ouvertes soient surveillees par un autre
   *   agent, un nouveau, qui regarde le prix regulierement sur DexScreener
   *   pour voir a combien de profit on est — c'est long de voir la position
   *   bouger, ce qui interesse les gens c'est le market cap et combien on
   *   est. »
   *
   * La Sentinelle regarde deja les positions, mais pour DECIDER : elle coupe
   * quand le sol se derobe, et elle le fait au rythme du tour, toutes les
   * deux minutes et demie, entre deux lectures de jetons neufs. Ce n'est pas
   * la meme chose que REGARDER : un chiffre qui ne bouge qu'une fois par deux
   * minutes et demie donne une position immobile a l'ecran.
   *
   * Le Veilleur ne decide rien. Il relit le prix ET la capitalisation des
   * positions ouvertes, souvent, et rien d'autre. Il ne peut pas vendre, il
   * ne peut pas ouvrir : separer celui qui regarde de celui qui coupe est ce
   * qui permet de le faire tourner vite sans lui donner de pouvoir. */
  { key: 'veilleur', nom: 'Watcher', emoji: '👁️', couleur: '#4bb3fd', role: 'suivi', ordre: 10,
    mission: 'Re-reads price and cap on open positions, often, and decides nothing',
    traits: [] },
];
/* Les gardes reordonnables. Le Scout est forcement premier — il n'y a rien a
   juger avant d'avoir trouve. L'Oracle est forcement dernier parmi ceux qui
   jugent : sa note se sert de tout ce que les autres ont lu, donc le mettre
   devant ne ferait economiser aucun appel. Banquier et Closer viennent apres,
   et seulement si le jeton a passe. */
const REORDONNABLES = ['warden', 'whale', 'whisper'];

/* ------------------------------------------------------------------- l'etat */
function rosterNeuf() { return JSON.parse(JSON.stringify(ROSTER_DEPART)); }
/* ---- POURQUOI LA VERSION PASSE A 3 ----
 * « Remets aussi toutes les données à zéro, il y a eu un bug, on a un solde à
 *   500 millions de dollars. »
 *
 * Ce solde vient d'une division : le rendement se calcule en
 * (prix - prix0) / prix0, et un jeton a tres faible decimale relu depuis une
 * autre source donnait un rapport a plusieurs millions pour cent. Trente
 * dollars de mise devenaient des centaines de millions de papier. C'est
 * corrige — au-dela de bornes plausibles, plus rien n'est comptabilise — mais
 * la tresorerie enregistree, elle, reste fausse, et TOUT ce qui en descend
 * l'est aussi : la courbe, le meilleur multiple, le releve du Banquier, le
 * regime de caisse, et donc les mises a venir.
 *
 * Un etat faux ne se repare pas a la main : on ne sait pas quelles positions
 * ont ete empoisonnees ni de combien. Il se jette. Le numero de version sert
 * exactement a ca : au premier demarrage du code corrige, l'ancien etat est
 * mis de cote et la colonie repart proprement — sans que personne ait a
 * toucher au serveur.
 *
 * Ce qui est perdu est perdu : des semaines de memoire d'agents. C'est le prix
 * d'une tresorerie a laquelle on peut se fier, et l'inverse ne vaut rien. */
const VERSION_ETAT = 3;

function etatNeuf() {
  return {
    v: VERSION_ETAT, tresor: DEPART, trades: 0, gains: 0, meilleur: 0, meilleurSym: '',
    courbe: [DEPART], flux: [], positions: [], memoire: {}, compteurs: {}, releves: [],
    pons: { jetons: {}, deployeurs: {}, lu: 0 },
    pads: { secretpad: { jetons: {}, createurs: {}, bloc: 0, lu: 0 }, hood: { jetons: {}, createurs: {}, courbe: {}, lu: 0 } },
    ouvertures: 0, maj: 0, dernierTour: 0, candidats: [], derniereErreur: null,
    depuis: Date.now(), tours: 0, toursDepuisOrdre: REPOS_ORDRE_TOURS,
    seuil: SEUIL, derniers: [], depuisAjustement: 0, suites: [], sortieEssais: 0,
    ombres: [], audit: {}, profils: {},
    /* les prix d'entree bookes par jeton, 14 jours : voir `vetoRentree` */
    entrees: {},
    /* Le coût d'aller-retour MESURÉ par case (age×mc), depuis les devis que le
       cobaye fait déjà sur les candidats — pour juger l'audit en NET, pas en
       brut. Vide au départ : l'audit reste brut tant qu'une case n'a pas de
       mesure, puis se nette case par case. Voir `noteCoutCase`/`coutCelluleDe`. */
    coutCase: {},
    /* l audit du Conseiller : par avis, ce que ses jetons ont fait */
    auditConseil: {},
    /* le fond de rendement que toute case se compare a (voir `apprendBase`),
       et la marque que le seuil a ete pose pour des notes centrees */
    base: null, adjCentre: true,
    /* les quarante dernieres positions reglees : suivie (0) ou perdue (1) */
    suivis: [],
    /* ce que la colonie vient de faire, pour Telegram et le portefeuille */
    signaux: [],
    /* la structure, qui est une donnee et non du code */
    roster: rosterNeuf(), ordreRevu: 0, journalStructure: [],
    /* ce qu'on a deja juge, pour ne pas le rejuger en boucle */
    connus: {},
    /* le releve de chaque service */
    services: {},
    /* pourquoi elle n'achete pas : les refus par famille, sur une fenetre */
    refusFamilles: {}, refusVus: 0, toursSansAchat: 0, desserreDernier: 0,
    /* le banquier */
    banque: { methode: 'part', memoire: {}, serie: 0, pic: DEPART, arret: null },
  };
}
let E = etatNeuf();

function charge() {
  PF.charge();
  let brut = null;
  try { brut = JSON.parse(fs.readFileSync(FICHIER, 'utf8')); } catch (e) { brut = null; }
  if (!brut || typeof brut !== 'object') return;
  /* ---- UNE FORME PLUS ANCIENNE SE COMPLETE ; UN ETAT FAUX SE JETTE ----
   * Les deux ne sont pas la meme chose. Un champ qui manque parce que le code
   * a evolue se remplit — jeter la-dessus effacerait des semaines
   * d'apprentissage a chaque correction. Mais un etat dont les CHIFFRES sont
   * faux ne peut pas etre complete : il n'y a rien a garder dedans. */
  if ((brut.v || 1) < VERSION_ETAT) {
    try {
      fs.writeFileSync(FICHIER + '.v' + (brut.v || 1) + '.abandonne', JSON.stringify(brut));
    } catch (e) { /* on garde une copie si on peut, ca ne doit pas bloquer le depart */ }
    console.warn('[ai] etat en version ' + (brut.v || 1) + ' (tresorerie enregistree : '
      + Math.round(brut.tresor || 0) + ') — mis de cote, la colonie repart de $' + DEPART);
    E = etatNeuf();
    E.journalStructure = [{ t: Date.now(), quoi: 'remise', chiffres: null,
      txt: 'Everything restarted from zero: the recorded treasury ($'
         + Math.round(brut.tresor || 0) + ') came from a nonsensical re-read price, not from a '
         + 'market. A wrong figure cannot be repaired — and everything derived from it was wrong '
         + 'with it.' }];
    sauve();
    return;
  }
  const n = etatNeuf();
  /* Releve AVANT que les champs manquants soient completes : un etat d'avant
     le fond n'a pas cette marque, et c'est son absence qui declenche la mise
     au centre. La completer d'abord l'aurait posee a « deja fait ». */
  const dejaCentre = brut.adjCentre === true;
  for (const k of Object.keys(n)) if (!(k in brut)) brut[k] = n[k];
  brut.adjCentre = dejaCentre;
  if (!Array.isArray(brut.courbe) || !brut.courbe.length) brut.courbe = [DEPART];
  if (!Array.isArray(brut.flux)) brut.flux = [];
  if (!Array.isArray(brut.positions)) brut.positions = [];
  if (!brut.memoire || typeof brut.memoire !== 'object') brut.memoire = {};
  if (!brut.compteurs || typeof brut.compteurs !== 'object') brut.compteurs = {};
  if (!Array.isArray(brut.releves)) brut.releves = [];
  if (!brut.pons || typeof brut.pons !== 'object') brut.pons = { jetons: {}, deployeurs: {}, lu: 0 };
  if (!brut.connus || typeof brut.connus !== 'object') brut.connus = {};
  if (!brut.services || typeof brut.services !== 'object') brut.services = {};
  if (!Array.isArray(brut.journalStructure)) brut.journalStructure = [];
  if (!brut.banque || typeof brut.banque !== 'object') brut.banque = n.banque;
  if (!brut.banque.memoire || typeof brut.banque.memoire !== 'object') brut.banque.memoire = {};
  if (!(brut.banque.pic > 0)) brut.banque.pic = Math.max(DEPART, brut.tresor || DEPART);
  /* ---- LE ROSTER RELU DOIT RESTER JOUABLE ----
   * Un etat d'avant la structure mobile n'a pas de roster : on lui donne celui
   * du depart plutot que de le laisser sans agents. Et un roster relu doit
   * porter au moins les agents de base — un fichier tronque ou bricole ne doit
   * pas pouvoir faire disparaitre le Warden, c'est-a-dire le controle du
   * contrat. */
  if (!Array.isArray(brut.roster) || !brut.roster.length) brut.roster = rosterNeuf();
  for (const base of ROSTER_DEPART) {
    const vif = brut.roster.find((a) => a && a.key === base.key);
    if (!vif) { brut.roster.push(JSON.parse(JSON.stringify(base))); continue; }
    /* ---- CE QUI S'AFFICHE VIENT DU CODE, CE QUI S'APPREND VIENT DE L'ETAT ----
     * Le roster est ecrit dans le fichier d'etat de la colonie. Un agent deja
     * present y gardait son nom et sa mission d'il y a des semaines : reecrire
     * ces phrases dans le code ne changeait rien a l'ecran, parce que le
     * fichier relu les ecrasait a chaque demarrage. C'est exactement ce qui est arrive en
     * passant l'interface a l'anglais — les missions traduites ne sont jamais
     * sorties du fichier source.
     * Les quatre champs ci-dessous ne sont QUE de l'affichage : ils sont donc
     * repris du code a chaque lecture. Tout le reste — `ordre`, `traits`,
     * `vus`, `bloques` — est ce que la colonie a mesure, et n'est pas touche :
     * l'ordre des gardes et le decoupage des traits sont appris, pas ecrits. */
    vif.nom = base.nom;
    vif.emoji = base.emoji;
    vif.couleur = base.couleur;
    vif.mission = base.mission;
    /* ---- UN TRAIT NOUVEAU DANS LE CODE REJOINT L'AGENT ----
     * Le decoupage des traits est appris et vient de l'etat — mais un trait
     * qui n'existait pas quand l'etat a ete ecrit n'y sera jamais. On
     * l'ajoute ; ce que l'agent avait appris sur les autres reste. */
    if (Array.isArray(vif.traits)) {
      const noms = new Set(vif.traits.map((x) => nomTrait(x)));
      for (const tr of (base.traits || [])) if (!noms.has(nomTrait(tr))) vif.traits.push(tr);
    }
  }
  brut.roster = brut.roster.filter((a) => a && a.key && Array.isArray(a.traits));
  recadreLesBornes(brut);
  E = brut;
  /* scoutVu double jusqu'au 27/09 : ramene a scoutOk + scoutBloque, la somme
     exacte des examens du Scout (verifiee sur le releve du 26/09 : 850 976 / 2
     = 425 488 = 48 011 + 377 477). Idempotent : un compteur juste n'est pas
     touche. */
  {
    const c = E.compteurs || {};
    const vrai = (c.scoutOk || 0) + (c.scoutBloque || 0);
    if (vrai > 0 && (c.scoutVu || 0) > vrai) c.scoutVu = vrai;
  }
  regroupeAudit();
  centreLesNotes();
  semeLesEntrees();
}

/* ---- UNE VALEUR APPRISE SOUS D'ANCIENNES BUTEES N'EST PAS UNE VALEUR APPRISE ----
 * Le plafond de capitalisation dormait a 50 000 $ parce que c'etait la butee
 * basse, pas parce que l'audit l'y avait mene. Quand les butees d'une borne
 * bougent dans le code, la valeur du fichier a ete apprise dans un autre
 * espace : elle rend la place au defaut, et l'apprentissage repart. Les
 * autres bornes gardent la leur. Un etat ecrit avant que les butees soient
 * notees dans le fichier est un etat ecrit sous celles d'avant le 12/09/2026 :
 * elles sont ici, pour qu'on puisse le lire. */
const BUTEES_AVANT = { ageMin: '4/90', liqParMise: '8/60', mcMax: '50000/1000000', pumpMax: '50/300' };
function buteesDuCode() {
  const o = {};
  for (const k of Object.keys(BORNES)) o[k] = BORNES[k].min + '/' + BORNES[k].max;
  return o;
}
function recadreLesBornes(brut) {
  const code = buteesDuCode();
  const avant = (brut.butees && typeof brut.butees === 'object') ? brut.butees : Object.assign({}, BUTEES_AVANT);
  const apres = {};
  for (const k of Object.keys(code)) {
    apres[k] = code[k];
    if (avant[k] === code[k]) continue;
    const v = brut.bornes && brut.bornes[k];
    if (typeof v !== 'number') continue;
    /* ---- TROIS CAS, PAS UN ----
     * 17 septembre. Une valeur posee SUR une ancienne butee n'a rien appris :
     * elle dormait contre un mur (le plafond a 50 000 le 12/09) — elle repart
     * du defaut. Une valeur que la nouvelle limite depasse (630 000 quand la
     * butee haute descend a 500 000) a ete apprise en montant : seule la
     * limite bouge, elle est ramenee dessus. Une valeur que les nouvelles
     * limites contiennent encore, et qui ne touchait aucune ancienne, est
     * gardee : rien ne l'a contredite. */
    const [oMin, oMax] = String(avant[k] || '').split('/').map(Number);
    const b = BORNES[k];
    let apresV, pourquoi;
    if (v === oMin || v === oMax) {
      apresV = undefined;
      pourquoi = 'it sat on an old limit, so it had learned nothing: it starts again from the code default (' + nEnv(b.env, b.defaut) + ')';
    } else if (v < b.min || v > b.max) {
      apresV = Math.min(b.max, Math.max(b.min, v));
      pourquoi = 'the new limit moved past it: it is brought back to ' + apresV;
    } else continue;
    if (apresV === undefined) delete brut.bornes[k]; else brut.bornes[k] = apresV;
    if (!Array.isArray(brut.journalStructure)) brut.journalStructure = [];
    brut.journalStructure.unshift({ t: Date.now(), quoi: 'bornes',
      chiffres: { cle: k, avant: v, apres: apresV === undefined ? null : apresV, butees: avant[k] || null, nouvelles: code[k] },
      txt: 'The learned bound ' + k + ' (' + v + ') was learned between the old limits ('
         + (avant[k] || 'none') + '); the limits are now ' + code[k] + ', and ' + pourquoi + '.' });
  }
  brut.butees = apres;
}

/* ---- UN ETAT D'AVANT LE FOND REPART AVEC LE SEUIL DU DEPART ----
 *
 * Le seuil en vigueur — 65 sur le serveur, apres etre monte a 70 — a ete
 * appris sur des notes gonflees d'un fond de +25 (voir `apprendBase`). Une
 * fois le fond soustrait, les memes jetons notent 25 points de moins, et un
 * seuil a 65 ne laisserait plus rien passer pendant des heures : le
 * desserrage par silence mettrait sept heures a le ramener a 45. Autant de
 * temps sans mesure, donc sans apprentissage.
 *
 * On remet donc le seuil a sa valeur de depart, UNE FOIS, et on le dit dans
 * le journal. Rien d'autre n'est touche : la memoire des cases reste — c'est
 * la soustraction qui la rend lisible, pas un effacement — et le fond est
 * amorce depuis elle, pour que la premiere note centree ne repose pas sur
 * vingt observations a venir mais sur les six cents deja faites. Amorce avec
 * une confiance modeste : c'est une estimation, et elle le sait. */
function centreLesNotes() {
  if (E.adjCentre) return;
  E.adjCentre = true;
  let n = 0, s = 0;
  for (const k of apprenants()) {
    const m = E.memoire[k] || {};
    for (const t in m) for (const v in m[t]) { const c = m[t][v]; if (c && c.n > 0) { n += c.n; s += c.s; } }
  }
  if (n >= BASE_MIN_OBS && (!E.base || !(E.base.n > 0))) {
    const moy = s / n, poids = 60;
    E.base = { n: poids, s: moy * poids, s2: moy * moy * poids, maj: Date.now() };
  }
  const avant = seuilCourant();
  if (avant !== SEUIL) {
    E.seuil = SEUIL;
    E.depuisAjustement = 0;
    journal('strategie', 'Entry threshold ' + avant + ' → ' + SEUIL + '. Scores are now centred: '
      + 'the learned adjustment used to add the same ~+25 to every token, and this threshold was '
      + 'learned against those inflated scores. Reset once, to the starting value'
      + (E.base ? ' (background return seeded at ' + (E.base.s / E.base.n).toFixed(1) + '%)' : '') + '.',
      [{ seuilAvant: avant, seuilApres: SEUIL, fond: E.base ? Math.round(E.base.s / E.base.n * 10) / 10 : null }]);
  }
}

/* ---- LES ANCIENNES CASES SE REGROUPENT, ELLES NE SE JETTENT PAS ----
 * La cle de l'audit change de forme : elle nomme desormais la REGLE et non le
 * jeton. Repartir de zero effacerait des semaines d'observations pour un
 * changement de nom — et repartirait justement sur la question qu'on essaie
 * enfin de pouvoir poser. On refond donc les anciennes cases dans les
 * nouvelles, en additionnant. C'est sans risque : ce sont les memes jetons,
 * comptes une seule fois, sous un nom qui les rassemble. */
function regroupeAudit() {
  if (!E.audit || typeof E.audit !== 'object') return;
  const neuf = {};
  let refondues = 0;
  for (const cle in E.audit) {
    const a = E.audit[cle];
    if (!a || typeof a.n !== 'number') continue;
    const i = cle.indexOf(' · ');
    const k = i < 0 ? cle : cle.slice(0, i + 3) + familleRefus(cle.slice(i + 3));
    if (k !== cle) refondues++;
    const d = neuf[k] || (neuf[k] = { n: 0, s: 0, montes: 0, effondres: 0 });
    d.n += a.n; d.s += a.s; d.montes += a.montes || 0; d.effondres += a.effondres || 0;
    /* ---- ET LA COLONNE STRATEGIE, QUI PARTAIT A CHAQUE REGROUPEMENT ----
     * Releve du 18 septembre 2026, par trois chiffres qui ne pouvaient pas
     * coexister : le compteur disait 30 006 rejeux, les jeux concurrents en
     * avaient garde 28 887 dans `E.variantes` — et l'audit n'en montrait que
     * 43. Or `rejoueLOmbre` ecrit les trois au meme instant. Une seule chose
     * reconstruit `E.audit` : cette fonction, qui recopiait n, s, montes et
     * effondres en OUBLIANT nStrat et strat. A chaque redemarrage — Railway en
     * fait une centaine par mois — la colonne « ce que la strategie aurait
     * fait » repartait de zero, et « already up too far » se lisait avec deux
     * observations la ou il y en avait des milliers. La regle etait donc
     * injugeable sur la seule colonne qui dise ce qu'elle aurait RAPPORTE. */
    if (a.nStrat) { d.nStrat = (d.nStrat || 0) + a.nStrat; d.strat = (d.strat || 0) + (a.strat || 0); }
    /* Et les ombres parties sans lecture (27/09) : meme lecon que nStrat. */
    if (a.sansLecture) d.sansLecture = (d.sansLecture || 0) + a.sansLecture;
  }
  /* Les jours de la fenetre de 7 jours se regroupent de la meme facon. */
  if (E.audit7 && typeof E.audit7 === 'object') {
    for (const j in E.audit7) {
      const J = E.audit7[j], nj = {};
      for (const cle in J) {
        const a = J[cle];
        if (!a || typeof a.n !== 'number') continue;
        const i = cle.indexOf(' · ');
        const k = i < 0 ? cle : cle.slice(0, i + 3) + familleRefus(cle.slice(i + 3));
        const d = nj[k] || (nj[k] = { n: 0, s: 0, montes: 0, effondres: 0 });
        d.n += a.n; d.s += a.s || 0; d.montes += a.montes || 0; d.effondres += a.effondres || 0;
        if (a.nStrat) { d.nStrat = (d.nStrat || 0) + a.nStrat; d.strat = (d.strat || 0) + (a.strat || 0); }
        if (a.sansLecture) d.sansLecture = (d.sansLecture || 0) + a.sansLecture;
      }
      E.audit7[j] = nj;
    }
  }
  if (refondues) {
    console.log('[ai] audit : ' + refondues + ' case(s) regroupee(s) par regle plutot que par jeton — '
      + Object.keys(E.audit).length + ' → ' + Object.keys(neuf).length);
    E.audit = neuf;
  }
}

/* Ecriture atomique : fichier temporaire, puis rename. Une coupure au milieu
   laisse l'ancien intact. C'est la meme precaution que pour l'argent des
   joueurs — celui-ci ne porte que du papier, mais des semaines
   d'apprentissage perdues sont perdues quand meme. */
function sauve() {
  try {
    if (E.courbe.length > 2000) E.courbe = E.courbe.slice(-2000);
    if (E.flux.length > 200) E.flux = E.flux.slice(0, 200);
    if (E.journalStructure.length > 60) E.journalStructure = E.journalStructure.slice(0, 60);
    oublieLesVieuxConnus();
    oublieLesVieillesEntrees();
    fs.mkdirSync(path.dirname(FICHIER), { recursive: true });
    fs.writeFileSync(TMP, JSON.stringify(E));
    fs.renameSync(TMP, FICHIER);
  } catch (e) { /* disque plein ou volume absent : on continue sans garder */ }
  PF.sauve();                    /* son propre fichier, au plus toutes les dix minutes */
}

/* La memoire des jetons deja juges ne peut pas grossir sans fin : on garde les
   plus recemment vus, et les bannis definitifs en priorite — ce sont eux qui
   font economiser le plus d'appels. */
function oublieLesVieuxConnus() {
  const cles = Object.keys(E.connus);
  if (cles.length <= SURV_MAX) return;
  cles.sort((a, b) => (E.connus[b].dernier || 0) - (E.connus[a].dernier || 0));
  const gardes = new Set(cles.slice(0, SURV_MAX));
  /* ---- CEUX QU'ON ATTEND EXPRES NE SE PERDENT PAS ----
   * La colonie voit une vingtaine de jetons par tour, toutes les deux minutes
   * et demie : quatre cents a l'heure. Un jeton mis de cote a deux minutes
   * pour etre rejuge a deux heures serait donc oublie bien avant d'y arriver,
   * et la regle d'age n'aurait jamais ramene personne — elle aurait
   * simplement arrete d'acheter. On garde donc ceux qui attendent leur age,
   * tant qu'ils sont dans la fenetre ou ils peuvent revenir. */
  const now = Date.now();
  for (const k of cles) {
    const c = E.connus[k];
    if (!c.verdict || !REFUS_AGE.test(c.verdict)) continue;
    const age = now - (c.ne || now);
    if (age <= AGE_MAX_MIN * 60000) gardes.add(k);
  }
  for (const k of cles) if (!gardes.has(k) && !E.connus[k].permanent) delete E.connus[k];
  /* et si les bannis a eux seuls debordent, on lache les plus vieux aussi */
  const reste = Object.keys(E.connus);
  if (reste.length > SURV_MAX * 2) {
    reste.sort((a, b) => (E.connus[a].dernier || 0) - (E.connus[b].dernier || 0));
    for (const k of reste.slice(0, reste.length - SURV_MAX * 2)) delete E.connus[k];
  }
}

/* ---- LE RELEVE DE CHAQUE SERVICE ----
 * Essais et reponses, par service. C'est ce qui permet de DIRE qu'une source
 * ne repond plus, au lieu de la voir echouer en silence et de croire que la
 * chaine est vide. */
/* ---- UN RELEVE QUI N'OUBLIE JAMAIS DECRIT UN PASSE, PAS UN PRESENT ----
 *
 * Ces compteurs vivent dans l'etat, donc ils survivent aux redemarrages, donc
 * ils totalisent TOUTE la vie du service. C'est ce qu'on veut d'un journal, et
 * c'est exactement ce qu'il ne faut pas pour une alerte : le noeud a cle
 * affichait « 11 696 refus sur 11 696 appels, 100 % » et envoyait verifier une
 * cle sur drpc.org, alors que le code avait deja retenu les methodes qu'il ne
 * sert pas et ne l'appelait plus. L'alerte decrivait un incident termine avec
 * les mots d'un incident en cours.
 *
 * On glisse donc la fenetre, comme pour les familles de refus : au-dela de
 * SERVICE_FENETRE essais, on divise tout par deux. Les proportions sont
 * conservees — un service qui refuse toujours reste a 100 % — mais un service
 * qui s'est remis remonte en quelques centaines d'appels au lieu de trainer sa
 * mauvaise reputation pour toujours. Le nombre affiche cesse d'etre un total
 * historique, et devient ce qu'il pretendait deja etre : ce qui se passe en ce
 * moment. */
const SERVICE_FENETRE = 600;

function noteService(nom, ok, detail) {
  const s = E.services[nom] || (E.services[nom] = { essais: 0, reussites: 0, dernier: 0, dernierEchec: null });
  s.essais++;
  s.dernierEssai = Date.now();
  if (ok) { s.reussites++; s.dernier = Date.now(); s.dernierEchec = null; s.echecsSuite = 0; }
  else {
    s.echecsSuite = (s.echecsSuite || 0) + 1;
    s.dernierEchec = String(detail || 'echec').slice(0, 80);
    /* ---- LE VRAI MESSAGE, PAS SES QUATRE-VINGTS PREMIERS CARACTERES ----
     * Rapport du 27 septembre 2026 : la phrase d'Alchemy sur un jeton a plus
     * de 10 000 transferts ne se lisait qu'a travers `dernierEchec`, coupe a 80
     * caracteres — et « cap of 10K logs » tombe au caractere 167 de la phrase
     * connue. On garde donc le message entier (400 caracteres) et les
     * messages DISTINCTS par noeud, comptes : c'est ce qui dira ce qu'Alchemy
     * repond vraiment, au lieu de le deduire d'un commentaire. */
    if (/^chaine/.test(nom)) {
      const m = String(detail || 'echec').slice(0, 400);
      s.dernierEchecComplet = m;
      if (!s.messages || typeof s.messages !== 'object') s.messages = {};
      if (s.messages[m] !== undefined || Object.keys(s.messages).length < 6) s.messages[m] = (s.messages[m] || 0) + 1;
    }
  }
  if (/^chaine/.test(nom)) noteNoeudDate(nom, ok);
  if (s.essais > SERVICE_FENETRE) {
    s.essais = Math.round(s.essais / 2);
    s.reussites = Math.min(s.essais, Math.round(s.reussites / 2));
  }
}

/* ---- UNE SOURCE MORTE DORT, ELLE N'EST PAS APPELEE A CHAQUE TOUR ----
 * Releve du 26/12/2026 sur /ai/colonie : « pons · graduations » 444 essais,
 * 1 reussite, 403 depuis le 06/10 ; « hood.fun · board » 459 essais,
 * 1 reussite, 503 depuis le 14/10 (un tableau de 400 ko demande pour rien).
 * Apres SOMMEIL_APRES echecs D'AFFILEE, la source n'est plus essayee qu'une
 * fois toutes les SOMMEIL_MS : si elle revient, la premiere reussite la
 * reveille (echecsSuite repart a 0). Aucune decision d'achat ne change : une
 * source morte ne fournissait deja aucun jeton. */
const SOMMEIL_APRES = 20;
const SOMMEIL_MS = 6 * 3600e3;
function sourceEndormie(nom) {
  const s = E.services && E.services[nom];
  if (!s) return false;
  /* Un etat sauve avant ce compteur : une source sans reussite depuis plus d'un
     jour, et dont le dernier essai a echoue, compte comme deja endormie. */
  const vieille = s.echecsSuite === undefined && s.dernierEchec && Date.now() - (s.dernier || 0) > 24 * 3600e3;
  if (!vieille && (s.echecsSuite || 0) < SOMMEIL_APRES) return false;
  return Date.now() - (s.dernierEssai || 0) < SOMMEIL_MS;
}

/* ---- LES LECTURES DE CHAINE, DATEES PAR HEURE ----
 * Rapport du 27 septembre 2026 : l'alerte « les noeuds refusent 44 % des
 * lectures » additionnait des compteurs qui se divisent par deux au-dela de
 * 600 essais (`SERVICE_FENETRE`) : ~1 h 30 pour Alchemy, plus de TROIS JOURS
 * pour le noeud officiel, rarement appele. Deux fenetres d'ages differents
 * dans un seul chiffre — il est passe de 42 % a 53 % en seize minutes sans
 * que rien ne change. On date donc chaque lecture par heure UTC, par noeud,
 * sur 24 h, et l'alerte lit la MEME fenetre pour tous (`NOEUDS_FENETRE_H`). */
const NOEUDS_HEURES_MAX = 24;
const NOEUDS_FENETRE_H = 6;
function heureNoeud(t) { return new Date(t).toISOString().slice(0, 13); }
function noteNoeudDate(cle, ok, foule) {
  if (!E.noeudsHeures || typeof E.noeudsHeures !== 'object') E.noeudsHeures = {};
  const H = E.noeudsHeures, h = heureNoeud(Date.now());
  const b = H[h] || (H[h] = {});
  const c = b[cle] || (b[cle] = { essais: 0, reussites: 0, foule: 0 });
  if (!foule) { c.essais++; if (ok) c.reussites++; }
  else c.foule++;
  const garde = new Set();
  for (let i = 0; i < NOEUDS_HEURES_MAX; i++) garde.add(heureNoeud(Date.now() - i * 3600e3));
  for (const k in H) if (!garde.has(k)) delete H[k];
}
/** Essais et reussites par noeud sur les `heures` dernieres heures. */
function noeudsSurFenetre(heures) {
  const H = E.noeudsHeures || {}, out = {};
  const garde = new Set();
  for (let i = 0; i < (heures || NOEUDS_FENETRE_H); i++) garde.add(heureNoeud(Date.now() - i * 3600e3));
  for (const h in H) {
    if (!garde.has(h)) continue;
    for (const cle in H[h]) {
      const c = H[h][cle], o = out[cle] || (out[cle] = { essais: 0, reussites: 0, foule: 0 });
      o.essais += c.essais || 0; o.reussites += c.reussites || 0; o.foule += c.foule || 0;
    }
  }
  return out;
}

/* ---- ET CE QU'UN NOEUD A REFUSE DE SERVIR SE RETIENT D'UNE VIE A L'AUTRE ----
 * `sansMethode` ne vivait qu'en memoire. A chaque redeploiement la colonie
 * reapprenait les memes trois refus, en les payant : quelques lectures rendues
 * « inconnu » a chaque demarrage pour une reponse qui ne change pas. On le
 * range dans le releve du service, qui est deja persiste. */
function poseSansMethode(n, methode) {
  if (!n.sansMethode) n.sansMethode = {};
  if (n.sansMethode[methode]) return false;
  n.sansMethode[methode] = true;
  const s = E.services[n.cle] || (E.services[n.cle] = { essais: 0, reussites: 0, dernier: 0, dernierEchec: null });
  if (!s.sansMethode) s.sansMethode = {};
  s.sansMethode[methode] = true;
  /* L'adresse a laquelle ce refus a ete appris : un refus de dRPC ne vaut
     rien contre le fournisseur qui le remplace a la meme place. */
  s.sansMethodeUrl = n.url;
  return true;
}
/* Au demarrage, on remet dans chaque noeud ce que le releve avait retenu —
   sauf si l'adresse du noeud a change depuis : ce qu'un fournisseur refusait
   ne dit rien du suivant, et le nouveau repart sans casier. */
function reprendSansMethode() {
  for (const n of noeuds()) {
    const s = E.services[n.cle];
    if (!s || !s.sansMethode) continue;
    /* Un releve d'avant ce champ n'a pas d'adresse : on ne sait pas contre
       qui ses refus ont ete appris. Mesure en direct : le nœud Alchemy
       heritait des 421 refus de dRPC et n'etait jamais appele. Sans adresse,
       ou avec une autre, le casier tombe et le nœud repart a zero. */
    if (s.sansMethodeUrl !== n.url) {
      delete s.sansMethode; delete s.sansMethodeUrl;
      s.essais = 0; s.reussites = 0; s.dernierEchec = null;
      n.sansMethode = {};
      continue;
    }
    if (!n.sansMethode) n.sansMethode = {};
    for (const m of Object.keys(s.sansMethode)) n.sansMethode[m] = true;
  }
}

/* ------------------------------------------------------------- les lectures */
const nn = (v) => { const x = parseFloat(v); return isNaN(x) ? 0 : x; };
/* ---- LE LOGO D'UN JETON, OU RIEN ----
 * Les deux flux qu'on lit deja en portent un ; on ne paie donc aucun appel de
 * plus pour l'avoir. Ce qui est ecarte ici compte autant que ce qui passe :
 *   - GeckoTerminal rend « missing.png » quand il n'en a pas. C'est une
 *     chaine, pas une absence : sans ce filtre le portefeuille afficherait
 *     une image cassee et croirait montrer le jeton ;
 *   - tout ce qui n'est pas http(s) est refuse. Cette adresse part telle
 *     quelle dans un `src` : un `javascript:` venu d'une reponse de service
 *     n'a rien a faire dans la page.
 * Quand il n'y a pas de logo, on rend `null` — et l'ecran montre le monogramme
 * plutot qu'un carre vide qui se lirait comme une image qui n'a pas charge. */
const urlImage = (u) => {
  const x = String(u || '').trim();
  if (!/^https?:\/\//i.test(x)) return null;
  if (/missing\.png$/i.test(x)) return null;
  return x.slice(0, 300);
};
const CACHE = { goplus: {}, ohlcv: {}, dex: {}, chaine: {}, trades: {}, poolDe: {}, octets: {}, lp: {} };
/* Une entree peut porter SA duree : un silence ne vaut pas une reponse, et ne
   doit pas etre garde aussi longtemps. */
const frais = (c, k, ttl) => { const x = c[k]; return (x && Date.now() - x.t < (x.ttl || ttl)) ? x.v : null; };
const garde = (c, k, v, ttl) => { c[k] = { t: Date.now(), v, ttl: ttl || undefined }; return v; };
const dors = (ms) => new Promise((r) => setTimeout(r, ms));

async function json(url, opts) {
  const r = await fetch(url, opts || {});
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
}

/* ---- LE NOEUD PUBLIC COUPE, ET IL FAUT LE PRENDRE AU SERIEUX ----
 * Mesure : sur six jetons a la file, QUATRE refus « Too Many Requests ». On
 * espace nos propres appels — plus efficace que de reprendre apres coup — avec
 * UNE reprise. Deux reprises sur un noeud qui refuse, c'est se faire couper
 * plus longtemps. Un echec reste un echec : il rend « inconnu ». */
/* ---- ET LE NOEUD DE LA CLE, QUAND IL Y EN A UNE ----
 * Il passe DEVANT les deux publics : c'est un debit qui nous appartient, alors
 * que les autres sont partages avec la terre entiere. Sa plage de journaux est
 * MESUREE, pas supposee : on part optimiste, et au premier refus de plage le
 * noeud retient la limite que le service annonce. Ecrire un chiffre a la main
 * ici, ce serait le croire sur parole — et se tromper en silence le jour ou il
 * change. */
function noeuds() {
  const l = [];
  const dk = (process.env.DRPC_API_KEY || '').trim();
  if (dk) {
    if (!noeuds._cle) noeuds._cle = { url: 'https://lb.drpc.org/ogrpc?network=robinhood&dkey=' + dk,
                                      cle: 'chaineCle', plageLogs: BLOCS_PLAFOND, dernier: 0 };
    l.push(noeuds._cle);
  }
  return l.concat(NOEUDS);
}

/* ---- LE NOEUD QU'ON PAIE PASSE DEVANT, ET IL VA PLUS VITE ----
 * `rpc` prend les noeuds dans l'ordre et s'arrete au premier qui repond. Avec
 * le nœud officiel en tete, un fournisseur pose dans RPC_SECOURS n'etait
 * appele que sur ses refus — mesure en direct : zero appel en dix tours,
 * pendant que le budget du tour s'epuisait sur le public. Quand RPC_SECOURS
 * est pose, c'est un debit qui nous appartient : il passe devant, et on
 * l'espace a 250 ms au lieu des 900 ms qu'impose le nœud partage. */
const NOEUD_OFFICIEL = { url: RPC_RH, cle: 'chaine', plageLogs: BLOCS_PLAFOND, dernier: 0, espace: 900 };
const NOEUD_SECOURS = { url: RPC_SECOURS, cle: 'chaine2', plageLogs: RPC_SECOURS_PLAGE, dernier: 0,
                        /* Un debit qui nous appartient : dix mille unites par seconde sur le
                           forfait paye, une lecture de journaux en vaut 75. Cent vingt
                           millisecondes, c'est huit lectures par seconde, loin du plafond. */
                        espace: SECOURS_POSE ? 120 : 900 };
const NOEUDS = SECOURS_POSE ? [NOEUD_SECOURS, NOEUD_OFFICIEL] : [NOEUD_OFFICIEL, NOEUD_SECOURS];
/* Le budget d'appels de chaine par tour : 26 sur un nœud public partage,
   60 quand un nœud a nous prend le gros du trafic. */
const BUDGET_TOUR = SECOURS_POSE ? 60 : 26;
/* ---- UN NOEUD QUI DIT « JE NE SERS PAS CETTE METHODE » EST CRU ----
 *
 * Releve sur la colonie apres treize heures : les deux noeuds dRPC ont rendu
 * « the method eth_getLogs does not exist/is not available » a CHACUN de leurs
 * 12 402 appels. Zero reussite, jamais. Ce n'est pas une saturation, ce n'est
 * pas un forfait : le reseau `robinhood` n'expose pas cette methode chez eux.
 *
 * Et on les rappelait a chaque lecture. Chaque somme de transferts payait donc
 * deux echecs certains avant d'arriver au seul noeud qui repond — lequel
 * saturait alors sous la charge entiere (1 801 refus sur 11 548), ce qui a
 * fait rater le budget d'appels 232 fois et laisse le Cobaye « non testable »
 * 27 fois sur 28, faute de detenteurs lus.
 *
 * On retient donc cette phrase-la comme on retenait deja la limite de plage :
 * elle vient du service, elle porte le NOM de la methode, et elle ne changera
 * pas d'ici la prochaine lecture.
 *
 * ---- ET LA SUITE : « IL GARDE LE RESTE » ETAIT FAUX ----
 *
 * Cette note disait que le noeud restait dans la liste pour tout le reste,
 * « `eth_call` et `eth_blockNumber` marchent tres bien chez lui ». Releve
 * suivant, sur la colonie : le noeud public refuse `eth_blockNumber`, le noeud
 * a cle refuse `eth_call`, et surtout — 1 153 appels a eux deux, ZERO reussite,
 * jamais, aucune methode. dRPC ne sert pas la chaine 4663. La cle n'y est pour
 * rien : la version publique echoue pareil.
 *
 * Apprendre methode par methode ne suffit alors pas. Chaque methode neuve se
 * paie une fois par noeud mort, et elle se paie cher : `unNoeud` espace ses
 * appels de 900 ms, donc chaque lecture attendait pres de deux secondes de
 * refus certains avant d'atteindre le seul noeud qui repond. C'est ce qui
 * faisait manquer le budget d'appels 261 fois par jour.
 *
 * On juge donc aussi le NOEUD, pas seulement ses methodes : beaucoup d'essais,
 * pas une reussite, il sort de la rotation. Avec un retour possible — un
 * service qui revient doit pouvoir etre retrouve — d'ou une tentative de
 * controle toutes les heures. Condamner sans appel un service qui peut
 * reapparaitre serait echanger une panne contre une autre. */
const SANS_METHODE = /the method ([\w_]+) (?:does not exist|is not available|not found)/i;
/* ---- UNE REVOCATION EST UNE REPONSE, PAS UNE PANNE ----
 * Le Cobaye demande au contrat ce qu'il ferait d'un envoi vers la piscine. Un
 * honeypot repond « execution reverted » — et c'est EXACTEMENT le
 * renseignement qu'on etait venu chercher. Le noeud, lui, a parfaitement
 * fonctionne : il a transmis la question et rapporte la reponse.
 *
 * Elle etait comptee comme un echec de lecture. Consequences mesurees sur la
 * colonie : le noeud officiel affichait 204 lectures reussies sur 462, avec
 * « execution reverted » comme dernier echec — donc chaque piege correctement
 * DETECTE degradait le taux de reussite de la chaine, et l'alerte annoncait
 * « 85 % des lectures refusees » en comptant des succes parmi elles. Le
 * chiffre servait ensuite a decider s'il fallait un autre fournisseur RPC :
 * il envoyait donc chercher une panne la ou le systeme faisait son travail.
 *
 * On note le noeud comme ayant repondu, et on releve quand meme l'erreur pour
 * que l'appelant y lise le refus du contrat. */
const EVM_REPONSE = /execution reverted|invalid opcode|out of gas|stack underflow|always failing/i;
/* ---- « TROP DE TRANSFERTS » EST UNE REPONSE, PAS UNE PANNE ----
 * Rapport du 27 septembre 2026 : ~91 % des appels rates au noeud officiel
 * (376 sur ~412, 23/09 → 26/09) sont des jetons a plus de 10 000 transferts,
 * que TOUS les fournisseurs plafonnent — l'officiel : « logs matched by query
 * exceeds limit of 10000 » ; Alchemy : « … with a cap of 10K logs in the
 * response ». Le noeud a repondu, et sa reponse est vraie : il y a foule.
 * Chaque jeton foule coutait 2 a 4 appels de plus (second noeud, seconde
 * passe, 1,8 s d'attente) et gonflait l'alerte. Le message est lu ENTIER
 * (voir `unNoeud`), et un essai verifie qu'un jeton tres frequente reste
 * reconnu quand Alchemy repond en premier. Et on n'apprend AUCUNE limite de
 * plage d'une telle reponse : « up to a 2K block range » y decrit la
 * requete sans plafond, pas le forfait. */
function fouleDe(msg) {
  const m = String(msg || '');
  const f = /exceeds limit of (\d+)/.exec(m);
  if (f) return parseInt(f[1], 10);
  const k = /cap of (\d+)k logs/i.exec(m);
  return k ? parseInt(k[1], 10) * 1000 : null;
}

/* Assez d'essais pour que « zero reussite » ne soit pas un coup de malchance :
   trois refus d'affilee arrivent, vingt-cinq sans une seule reussite, non. */
const NOEUD_MORT_ESSAIS = 25;
/* Et on retente quand meme, une fois par heure, pour lui laisser un retour. */
const NOEUD_RESONDE_MS = 60 * 60 * 1000;

/* Un noeud qui n'a jamais rien servi. La reponse est lue dans le releve, qui
   est persiste : la lecon survit donc au redemarrage, comme `sansMethode`. */
function noeudMort(n) {
  const s = E.services[n.cle];
  if (!s || s.reussites > 0 || s.essais < NOEUD_MORT_ESSAIS) return false;
  /* ---- ON N'ECARTE JAMAIS LE DERNIER QUI POURRAIT MARCHER ----
   * Sans cette condition, une panne passagere du noeud officiel au demarrage
   * — vingt-cinq lectures ratees d'affilee, ca arrive — le mettrait de cote
   * pour une heure, et la colonie se rabattrait sur deux noeuds qui ne
   * repondent pas davantage. On aurait echange une panne d'une minute contre
   * une heure d'aveuglement, en croyant faire une optimisation.
   * Ecarter n'a de sens que si l'on sait qu'autre chose fonctionne. */
  const unAutreMarche = Object.keys(E.services).some((k) => k !== n.cle
    && /^chaine/.test(k) && E.services[k] && E.services[k].reussites > 0);
  if (!unAutreMarche) return false;
  /* L'heure de controle : on le laisse repasser une fois, seul, pour voir. */
  if (Date.now() - (s.resonde || 0) > NOEUD_RESONDE_MS) return false;
  return true;
}

/* La plage demandee par un `eth_getLogs`, pour savoir quel noeud peut la
   servir. Une demande qu'on sait refusee n'est pas envoyee. */
/* ---- ELLE SE COMPTE COMME LE NOEUD LA COMPTE ----
 *
 * Releve sur la colonie apres soixante et une heures : le noeud a cle, 377
 * appels, 377 refus, tous avec la meme phrase — « ranges over 10000 blocks are
 * not supported on free plan ». Sa plage etait pourtant bien retenue a 10 000,
 * et la demande de secours de `lisChaine` faisait exactement 10 000.
 *
 * Exactement 10 000 blocs d'ECART — `toBlock - fromBlock`. Or de 100 a 110 il
 * y a onze blocs, pas dix : le noeud compte les deux bouts, et il refusait
 * donc chaque demande a un bloc pres. Un seul bloc de trop, 377 fois, et le
 * noeud de secours n'a jamais servi une seule lecture. La borne etait bonne,
 * c'est la regle qui la mesurait qui ne comptait pas comme lui. */
function plageDe(methode, params) {
  if (methode !== 'eth_getLogs') return 0;
  const f = params && params[0];
  if (!f || !f.fromBlock || !f.toBlock) return 0;
  const a = parseInt(f.fromBlock, 16), b = parseInt(f.toBlock, 16);
  return (isFinite(a) && isFinite(b)) ? Math.max(0, b - a + 1) : 0;
}
async function unNoeud(n, methode, params) {
  const depuis = Date.now() - n.dernier;
  const espace = n.espace || 900;
  if (depuis < espace) await dors(espace - depuis);
  n.dernier = Date.now();
  const r = await fetch(n.url, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: methode, params: params || [] }),
  });
  let j = null;
  try { j = await r.json(); } catch (e) { j = null; }
  const coupe = r.status === 429 || (j && j.error && (j.error.code === 429
    || /too many|rate/i.test(String(j.error.message || ''))));
  if (coupe) { const e = new Error('coupe'); e.coupe = true; throw e; }
  /* ---- LE CORPS DIT POURQUOI, LE CODE NE DIT QUE « NON » ----
   * On testait `!r.ok` en premier, et on jetait donc « ranges over 5000 blocks
   * are not supported » pour ne garder que « rpc 400 ». La raison etait dans la
   * reponse, et on la perdait — si bien que la limite de plage annoncee par le
   * service ne pouvait jamais etre retenue, et qu'on lui renvoyait la meme
   * demande refusee a chaque tour. Le message d'abord, le code en dernier
   * recours. */
  /* Le message ENTIER (400 caracteres), plus 80 : la phrase d'Alchemy dit
     « cap of 10K logs » au caractere 167 (27/09). Couper AVANT de reconnaitre
     la phrase, c'etait risquer de prendre un jeton tres frequente pour un
     jeton illisible. */
  if (j && j.error) throw new Error(String(j.error.message || 'rpc').slice(0, 400));
  if (!r.ok) throw new Error('rpc ' + r.status);
  if (!j) throw new Error('rpc illisible');
  return j.result;
}
/* On essaie les noeuds capables, dans l'ordre. Un refus pour saturation passe
   au suivant — c'est la seule facon d'avoir un second noeud qui serve a
   quelque chose. Un echec de tous reste un echec : il rend « inconnu ». */
async function rpc(methode, params) {
  const plage = plageDe(methode, params);
  const utiles = noeuds().filter((n) => plage <= n.plageLogs
    && !(n.sansMethode && n.sansMethode[methode]));
  /* Les morts sortent de la rotation — mais s'ils sont les seuls a pouvoir
     servir cette methode, on essaie quand meme : une lecture tentee et ratee
     vaut mieux qu'une lecture jamais tentee, et c'est la seule facon de voir
     qu'un service est revenu. */
  const vivants = utiles.filter((n) => !noeudMort(n));
  const capables = vivants.length ? vivants : utiles;
  if (!capables.length) throw new Error('no node serves ' + methode
    + (plage ? ' over a range of ' + plage + ' blocks' : ''));
  let derniere = null;
  for (let tour = 0; tour < 2; tour++) {
    for (const n of capables) {
      /* Ce qu'un noeud vient de dire de lui-meme vaut des la reprise : une
         limite de plage ou une methode absente apprises au premier passage
         lui epargnent la meme demande au second. Mesure au banc : deux refus
         d'Alchemy pour une seule lecture, le second identique au premier. */
      if (plage > n.plageLogs || (n.sansMethode && n.sansMethode[methode])) continue;
      try {
        /* On note l'heure AVANT l'appel : sinon un noeud mort retente a chaque
           lecture tant qu'il echoue, et l'heure de controle ne servirait a
           rien. Une tentative par heure, qu'elle reussisse ou non. */
        const s0 = E.services[n.cle];
        if (s0 && s0.reussites === 0 && s0.essais >= NOEUD_MORT_ESSAIS) s0.resonde = Date.now();
        const r = await unNoeud(n, methode, params);
        noteService(n.cle, true);
        return r;
      } catch (e) {
        derniere = e;
        /* Le contrat a repondu non : le noeud a fait son travail. On le note
           comme tel, et on releve quand meme pour que l'appelant lise le
           refus. Sans ca, un piege detecte se lisait comme un noeud en
           panne. */
        if (EVM_REPONSE.test(String(e.message || ''))) { noteService(n.cle, true); throw e; }
        /* Il y a foule : le noeud a repondu. Compte comme une reponse (datee a
           part), et rendu tout de suite — ni second noeud, ni seconde passe. */
        const nf = !e.coupe && fouleDe(e.message);
        if (nf) {
          noteService(n.cle, true);
          noteNoeudDate(n.cle, true, true);
          compte('rpcFouleRepondue');
          e.foule = nf;
          throw e;
        }
        noteService(n.cle, false, e.coupe ? 'sature' : e.message);
        /* Le service annonce sa limite de plage : on la RETIENT, au lieu de lui
           renvoyer la meme demande a chaque tour. */
        /* Le noeud nomme la methode qu'il ne sert pas : on ne la lui
           redemandera plus. Le reste de ses methodes, si. */
        const sm = SANS_METHODE.exec(String(e.message || ''));
        if (sm && poseSansMethode(n, sm[1])) {
          console.log('[ai] ' + n.cle + ' : ne sert pas ' + sm[1]
            + ' — retenu, on ne le lui redemandera plus (il garde le reste)');
        }
        /* ---- DEUX FOURNISSEURS, DEUX PHRASES POUR LA MEME LIMITE ----
         * dRPC : « ranges over 10000 blocks are not supported ». Alchemy, sur
         * le forfait gratuit : « Under the Free tier plan, you can make
         * eth_getLogs requests with up to a 10 block range ». Mesure le 6
         * septembre : 137 refus sur 430, tous celui-la — une limite de FORFAIT,
         * pas de quota, que le tableau de bord ne montre pas comme un
         * depassement. Tant que la phrase n'etait pas reconnue, chaque lecture
         * de journaux repartait vers ce noeud, et repartait refusee. */
        const m = /over (\d+) blocks/.exec(String(e.message || ''))
          /* La phrase d'Alchemy : « up to a 10 block range ». Elle etait coupee a
             quatre-vingts caracteres par `unNoeud` jusqu'au 27/09 ; le motif,
             qui ne lit que le debut, reste juste sur le message entier. */
          || /up to a (\d+)[ -]?bl/i.exec(String(e.message || ''))
          /* « up to a 2K block range » : le K compte pour mille. Lu comme
             « 2 », il aurait rendu le noeud aveugle pour de bon. */
          || (function () { const k = /up to a (\d+)k[ -]?bl/i.exec(String(e.message || '')); return k ? [k[0], String(parseInt(k[1], 10) * 1000)] : null; })();
        if (m) {
          const max = parseInt(m[1], 10);
          if (max > 0 && max < n.plageLogs) {
            n.plageLogs = max;
            console.log('[ai] ' + n.cle + ' : plage de journaux limitee a ' + max
              + ' blocs — retenu, on ne le redemandera plus');
          }
        }
        /* ---- ET ON PASSE AU NOEUD SUIVANT, QUELLE QUE SOIT L'ERREUR ----
         * Ici on s'arretait des qu'un noeud rendait autre chose qu'une
         * saturation. L'intention etait bonne — insister sur un noeud qui
         * repond « non » ne sert a rien — mais la consequence ne l'etait pas :
         * une cle perimee sur le noeud de tete rendait un 403, et la boucle
         * s'arretait la, SANS jamais essayer les deux noeuds publics qui
         * marchaient parfaitement. Une cle expiree valait donc moins que pas de
         * cle du tout, et rien ne l'aurait montre : les lectures rendaient
         * « inconnu », comme lors d'une saturation ordinaire.
         * L'erreur d'un noeud ne dit rien des autres. On continue. */
      }
    }
    if (tour === 0) await dors(1800);
  }
  throw derniere || new Error('rpc');
}
let blocCache = { n: 0, t: 0 };
async function blocCourant() {
  if (blocCache.n && Date.now() - blocCache.t < 5000) return blocCache.n;
  const n = parseInt(await rpc('eth_blockNumber'), 16);
  blocCache = { n, t: Date.now() };
  return n;
}

/* ---- LES POOLS QUI VIENNENT DE NAITRE ----
 * Trois pages du flux des nouveaux, et RIEN d'autre. Le flux des tendances a
 * ete essaye comme point de comparaison : il occupait une place et pouvait
 * finir en position, alors que ce n'est pas ce qu'on vient chercher. */
async function lisPools() {
  const pools = new Map(), toks = new Map();
  for (const page of [1, 2, 3]) {
    let d = null;
    try { d = await jsonGT('/new_pools?include=base_token,quote_token&page=' + page);
          noteService('pools', true); }
    catch (e) { noteService('pools', false, e.message); continue; }
    for (const inc of (d.included || [])) if (inc.type === 'token') toks.set(inc.id, inc.attributes);
    for (const p of (d.data || [])) {
      const a = p.attributes;
      const bt = p.relationships && p.relationships.base_token && p.relationships.base_token.data;
      const t = bt && toks.get(bt.id);
      if (!t || !t.address) continue;
      const qt = p.relationships && p.relationships.quote_token && p.relationships.quote_token.data;
      const q = qt && toks.get(qt.id);
      const addr = String(t.address).toLowerCase();
      const c = {
        addr, sym: (t.symbol || '?').toUpperCase().slice(0, 12), nom: (t.name || '').slice(0, 28),
        quote: q ? { sym: String(q.symbol || '').slice(0, 12), adr: String(q.address || '').toLowerCase() } : null,
        pool: a.address, origine: 'pools', logo: urlImage(t.image_url),
        prix: nn(a.base_token_price_usd),
        mc: nn(a.market_cap_usd) || nn(a.fdv_usd),
        liq: nn(a.reserve_in_usd),
        minutes: a.pool_created_at ? (Date.now() - Date.parse(a.pool_created_at)) / 60000 : null,
        cree: a.pool_created_at || null,
        tx: a.transactions || {},
        vol: { m5: nn(a.volume_usd && a.volume_usd.m5), h1: nn(a.volume_usd && a.volume_usd.h1),
               h6: nn(a.volume_usd && a.volume_usd.h6), h24: nn(a.volume_usd && a.volume_usd.h24) },
        ch_m5: nn(a.price_change_percentage && a.price_change_percentage.m5),
        ch_h1: nn(a.price_change_percentage && a.price_change_percentage.h1),
        ch_h6: nn(a.price_change_percentage && a.price_change_percentage.h6),
      };
      const prev = pools.get(addr);
      if (!prev || c.liq > prev.liq) pools.set(addr, c);
    }
    await dors(650);
  }
  return [...pools.values()];
}

/* ==========================================================================
 * GOPLUS : LA CLE ET LE SECRET
 *
 * « J'ai la GoPlus API mais il y a marqué App Key et App Secret, je sais pas
 *   laquelle copier-coller. »
 *
 * Les deux. Ce ne sont pas deux facons d'entrer, c'est une seule serrure a deux
 * pieces : la cle s'envoie en clair, le secret ne sort JAMAIS de la machine. On
 * les combine en une signature — sha1(cle + heure + secret) — qu'on echange
 * contre un jeton d'acces valable une heure. C'est ce jeton, et lui seul, qui
 * voyage ensuite sur chaque lecture.
 *
 * L'heure entre dans la signature pour qu'une signature interceptee ne serve
 * pas indefiniment. C'est aussi pourquoi une horloge serveur trop decalee fait
 * echouer l'authentification, et c'est la premiere chose a regarder si ca
 * refuse.
 *
 * ---- ET SANS CLE, TOUT MARCHE DEJA ----
 *
 * La lecture qu'on utilise repond sans authentification : c'est ce qui a servi
 * jusqu'ici. La cle ne debloque rien de nouveau, elle releve la limite de
 * debit. Donc au moindre probleme — jeton refuse, secret absent, horloge
 * decalee — on lit sans, et la colonie ne s'en apercoit pas.
 * ======================================================================== */
const GOPLUS_JETON_MS = 50 * 60e3;   /* le jeton vaut une heure ; on le renouvelle avant */
let goplusJeton = { valeur: null, jusqua: 0, essaye: false };

function goplusIdentifie() {
  return !!(process.env.GOPLUS_APP_KEY || '').trim() && !!(process.env.GOPLUS_APP_SECRET || '').trim();
}

async function goplusEntetes() {
  if (!goplusIdentifie()) return {};
  if (goplusJeton.valeur && Date.now() < goplusJeton.jusqua)
    return { Authorization: goplusJeton.valeur };
  const cle = process.env.GOPLUS_APP_KEY.trim();
  const secret = process.env.GOPLUS_APP_SECRET.trim();
  const t = Math.floor(Date.now() / 1000);
  try {
    const sign = require('crypto').createHash('sha1').update(cle + t + secret).digest('hex');
    const r = await fetch('https://api.gopluslabs.io/api/v1/token', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app_key: cle, time: t, sign }),
      signal: AbortSignal.timeout(12000),
    });
    const j = await r.json().catch(() => null);
    const jeton = j && j.result && j.result.access_token;
    if (!r.ok || !jeton) throw new Error('code ' + ((j && j.code) || r.status));
    goplusJeton = { valeur: jeton, jusqua: Date.now() + GOPLUS_JETON_MS, essaye: true };
    noteService('goplusCle', true);
    if (!goplusJeton.dit) { goplusJeton.dit = true; console.log('[ai] GoPlus : jeton obtenu, les lectures sont authentifiees'); }
    return { Authorization: jeton };
  } catch (e) {
    /* On le NOTE et on lit sans. Une horloge decalee de plus de quelques
       minutes suffit a faire echouer la signature : c'est la premiere chose a
       verifier si ca refuse. */
    noteService('goplusCle', false, String(e.message || e).slice(0, 50));
    goplusJeton = { valeur: null, jusqua: Date.now() + 5 * 60e3, essaye: true, dit: goplusJeton.dit };
    return {};
  }
}

/* ---- « IL A REPONDU » N'EST PAS « IL SAIT » ----
 * Sur un jeton de sept minutes, GoPlus rend SEPT champs : deux taxes vides,
 * une adresse, rien d'autre. Les lire comme « pas de honeypot, aucune
 * concentration, aucune taxe, code verifie » donnait trente points de surete
 * a un jeton dont on ne savait rien — sur la classe de jetons ou le risque de
 * fuite est le plus grand. Chaque champ est tri-etat. */
/* ---- CE QUE GOPLUS NOUS COUTE VRAIMENT (demande du proprietaire, 26 septembre 2026) ----
 * « Eviter de gaspiller des jetons GoPlus en n'analysant pas plusieurs fois le
 * meme jeton dans un temps court. » Releve du jour : `goplusMuet` 24 713 pour
 * `wardenVu` 25 214 — mais ces compteurs comptaient les CONSULTATIONS, cache
 * compris : le nombre d'appels RESEAU n'etait mesure nulle part, ni le temps
 * que GoPlus met a connaitre un jeton muet. Or c'est ce temps-la qui dit si
 * relire un silence toutes les TTL_GOPLUS_MUET (8 min) gaspille ou pas. On le
 * MESURE avant de toucher au delai (convention du depot) :
 *   goplusReseau / goplusCache       appels reellement faits / servis par le cache
 *   goplusReseauMuet                 appels reseau revenus sans rien
 *   goplusConnuApres_<tranche>       delai entre le 1er silence et la 1re vraie reponse
 *   goplusMuet24h                    jetons encore muets 24 h apres le 1er silence
 * Et deux lectures SIMULTANEES du meme jeton ne font plus qu'un appel. */
const GOPLUS_EN_VOL = new Map();          /* addr → promesse de la lecture en cours */
const GOPLUS_SILENCES = new Map();        /* addr → heure du premier silence (memoire, 24 h) */
function trancheDelai(ms) {
  const m = ms / 60e3;
  return m < 15 ? '0-15min' : m < 30 ? '15-30min' : m < 60 ? '30-60min' : m < 120 ? '1-2h' : m < 360 ? '2-6h' : '6-24h';
}
async function lisGoplus(t) {
  const c = frais(CACHE.goplus, t.addr, TTL_GOPLUS);
  if (c !== null) { t.g = c; compte('goplusCache'); return; }
  if (GOPLUS_EN_VOL.has(t.addr)) {
    await GOPLUS_EN_VOL.get(t.addr).catch(() => null);
    const d = frais(CACHE.goplus, t.addr, TTL_GOPLUS);
    if (d !== null) { t.g = d; compte('goplusCache'); return; }
  }
  /* ---- LE CODE DU CORPS, PAS LE STATUT HTTP ----
   * Rapport du 27 septembre 2026. GoPlus repond « 200 OK » meme quand il
   * refuse, et met l'erreur dans le corps : `code 4029` « too many requests »
   * (sans cle, apres ~10 appels en 13 s), `code 4012` « signature
   * verification failure » (en-tete Authorization invalide), sondes du 26/09
   * 22:13-22:17. Cette fonction ne regardait que le statut HTTP : le service
   * affichait 554 « reussites » sur 555, pendant que `goplusMuet` montait de
   * 5 596 sur 5 596 examens en trois jours — chaque refus devenait « GoPlus
   * ne connait pas le jeton ». Or la meme sonde, sans cle, rendait `code 1` et
   * une fiche sur 53 jetons sur 53 : le serveur ne recevait donc pas ce que
   * GoPlus sait.
   * Maintenant : le code est lu et compte par valeur (`goplusCode_<code>`) ;
   * `code 1` et `code 2` (fiche partielle) sont lus ; 2020/2021 sont des
   * silences ; une erreur (tout autre code, ou pas de reponse)
   * est comptee `goplusErreur` et n'est PAS un silence (`goplusReseauMuet`,
   * `goplusMuet24h` ne la voient plus). La decision ne bouge pas : sans fiche,
   * `have` reste faux et le Warden se tait, exactement comme avant, et la
   * relecture garde le delai d'un silence (TTL_GOPLUS_MUET). */
  let info = {}, erreur = null, goplusPartiel = false;
  const lecture = (async () => {
    const j = await json('https://api.gopluslabs.io/api/v1/token_security/4663?contract_addresses=' + t.addr,
                         { headers: await goplusEntetes() });
    return j || {};
  })();
  GOPLUS_EN_VOL.set(t.addr, lecture);
  compte('goplusReseau');
  try {
    const j = await lecture;
    const code = (j.code === undefined || j.code === null) ? 'absent' : String(j.code).slice(0, 12);
    compte('goplusCode_' + code);
    /* Table officielle des codes (docs.gopluslabs.io/reference/api-status-code,
     * relue le 27/09/2026) : 1 « Complete data prepared », 2 « Partial data
     * obtained [...] requested again in about 15 seconds ». Le code 2 PORTE une
     * fiche — la reponse habituelle pour un jeton de quelques minutes, soit
     * notre population. Avant le 27/09 cette fiche etait lue ; la jeter ferait
     * taire le Warden sur un pot de miel signale (essai : code 2 + is_honeypot
     * '1' → have faux, veto perdu). Elle reste donc lue, et le code 2 se relit
     * au delai court d'un silence pour recevoir la fiche complete.
     * 2020 « Non-contract address » et 2021 « No info for this contract » :
     * GoPlus a REPONDU qu'il ne sait rien — c'est un silence (date dans
     * GOPLUS_SILENCES), pas une erreur. */
    if (code === '1' || code === '2') {
      info = (j.result || {})[t.addr] || {};
      goplusPartiel = code === '2';
      noteService('goplus', true);
    } else if (code === '2020' || code === '2021') {
      info = {};
      noteService('goplus', true);
    } else {
      info = {};
      erreur = 'code ' + code + (j.message ? ' ' + String(j.message).slice(0, 60) : '');
      compte('goplusErreur');
      noteService('goplus', false, erreur);
    }
  } catch (e) {
    info = {};
    erreur = String((e && e.message) || e).slice(0, 80);
    compte('goplusErreur');
    noteService('goplus', false, e.message);
  }
  finally { GOPLUS_EN_VOL.delete(t.addr); }
  const su = (x) => x === '1';
  const hs = info.holders || [];
  let top = 0;
  for (const h of hs) {
    const p = nn(h.percent) * 100;
    if (Number(h.is_contract) === 1 || Number(h.is_locked) === 1) continue;
    if (/lock|burn|null/i.test(h.tag || '')) continue;
    if (p > top) top = p;
  }
  const lp = (info.lp_holders || []).reduce((s, h) =>
    s + ((Number(h.is_locked) === 1 || /lock|burn|null/i.test(h.tag || '')) ? nn(h.percent) * 100 : 0), 0);
  /* ---- GOPLUS SE CONTREDIT, ET C'EST LUI QUI NOUS LE DIT ----
   * Releve sur des jetons de deux minutes : il rend huit champs, dont
   * `is_in_dex: "0"` — alors qu'on vient de le TROUVER dans un pool. Cette
   * reponse-la est demontrablement fausse, ce qui apprend quelque chose sur
   * toutes les autres : ses zeros ne sont pas des observations, ce sont des
   * valeurs par defaut d'une fiche pas encore remplie.
   * Le probleme n'etait pas theorique. `is_open_source: "0"` etait lu comme
   * « code non verifie » et coutait huit points — appliques a un contrat que
   * GoPlus n'avait tout simplement pas encore regarde. On le penalisait pour
   * notre propre ignorance.
   * Quand il se contredit sur un fait qu'on connait, on considere qu'il ne
   * sait rien : c'est ce qu'il vient de prouver. */
  const seContredit = info.is_in_dex === '0' && !!t.pool;
  if (seContredit) compte('goplusSeContredit');
  t.g = garde(CACHE.goplus, t.addr, {
    have: !seContredit && (info.is_honeypot !== undefined || info.holder_count !== undefined
                           || info.is_open_source !== undefined),
    seContredit,
    honeypot: su(info.is_honeypot), cannotBuy: su(info.cannot_buy), pausable: su(info.transfer_pausable),
    ownerBal: su(info.owner_change_balance), selfd: su(info.selfdestruct),
    perslip: su(info.personal_slippage_modifiable), hpSame: su(info.honeypot_with_same_creator),
    slipMod: su(info.slippage_modifiable), cooldown: su(info.trading_cooldown), proxy: su(info.is_proxy),
    mintable: su(info.is_mintable), liste: su(info.is_blacklisted),
    taxeSue: !seContredit && info.buy_tax !== undefined && info.buy_tax !== '',
    buyTax: Math.round(nn(info.buy_tax) * 100), sellTax: Math.round(nn(info.sell_tax) * 100),
    detSue: !seContredit && info.holder_count !== undefined, holders: parseInt(info.holder_count) || 0,
    topSu: !seContredit && hs.length > 0, top: Math.round(top * 10) / 10, lp: Math.round(lp),
    codeSu: !seContredit && info.is_open_source !== undefined,
    unverified: !seContredit && info.is_open_source === '0',
    /* GoPlus a REFUSE la lecture : ce n'est pas « il ne connait pas le jeton ». */
    erreur: erreur || null,
  });
  /* Un silence se relit dans huit minutes, pas dans six heures. */
  if (!t.g.have && CACHE.goplus[t.addr]) CACHE.goplus[t.addr].ttl = TTL_GOPLUS_MUET;
  /* Une fiche partielle (code 2) aussi : la complete arrive « dans ~15 s ». */
  if (goplusPartiel && CACHE.goplus[t.addr]) CACHE.goplus[t.addr].ttl = TTL_GOPLUS_MUET;
  /* La mesure du delai : premier silence → premiere vraie reponse. */
  const maint = Date.now();
  for (const [a, t0] of GOPLUS_SILENCES) if (maint - t0 > 24 * 3600e3) { GOPLUS_SILENCES.delete(a); compte('goplusMuet24h'); }
  if (erreur) {
    /* Une erreur ne date aucun silence : elle ne dit rien du jeton. */
  } else if (!t.g.have) {
    compte('goplusReseauMuet');
    if (!GOPLUS_SILENCES.has(t.addr) && GOPLUS_SILENCES.size < 5000) GOPLUS_SILENCES.set(t.addr, maint);
  } else if (GOPLUS_SILENCES.has(t.addr)) {
    compte('goplusConnuApres_' + trancheDelai(maint - GOPLUS_SILENCES.get(t.addr)));
    GOPLUS_SILENCES.delete(t.addr);
  }
}

/* ---- LES SELECTEURS QU'ON CHERCHE DANS LE CODE ----
 * Les quatre premiers octets de keccak(signature), calcules une fois pour
 * toutes : un nom de fonction n'est pas son corps, mais un contrat sans
 * `mint` ne peut pas emettre, et c'est deja quelque chose de vrai. */
const SELECTEURS = {
  mint:  ['40c10f19', 'a0712d68', '449a52f8'],                          /* mint(address,uint256) mint(uint256) mintTo */
  liste: ['f9f92be4', '0ecb93c0', '153b0d1e', '455a4396', 'd01dd6d2', 'fe575a87', 'ffecf516', '9c0db5f3'],
  pause: ['8456cb59', '16c38b3c', '1031e36e'],                          /* pause() setPaused(bool) pauseTrading() */
  frais: ['69fe0e2d', '0b78f9c0', '2e5bb6ff', 'c647b20e', 'dc1052e2', '8cd09d50', '6db79437', '0cc835a3', '8b4cee08'],
};
const TTL_OCTETS = 24 * 3600e3;
/* Un selecteur est « expose » s'il apparait derriere un PUSH4 (0x63), a une
   position paire : c'est ainsi que le repartiteur d'un contrat compare le
   selecteur recu. Quatre octets pris au milieu d'une constante ne comptent
   pas. */
function exposeUn(hex, sels) {
  for (const sel of sels) {
    let i = hex.indexOf('63' + sel);
    while (i >= 0) { if (i % 2 === 0) return true; i = hex.indexOf('63' + sel, i + 1); }
  }
  return false;
}
async function lisCode(t) {
  const c = frais(CACHE.octets, t.addr, TTL_OCTETS); if (c !== null) return c;
  let code = null;
  try { code = await rpc('eth_getCode', [t.addr, 'latest']); } catch (e) { code = null; }
  if (typeof code !== 'string' || !/^0x[0-9a-fA-F]*$/.test(code) || code.length < 4)
    return garde(CACHE.octets, t.addr, { vu: false }, 10 * 60e3);   /* on redemandera, mais pas tout de suite */
  const hex = code.slice(2).toLowerCase();
  return garde(CACHE.octets, t.addr, { vu: true, octets: hex.length / 2,
    mint: exposeUn(hex, SELECTEURS.mint), liste: exposeUn(hex, SELECTEURS.liste),
    pause: exposeUn(hex, SELECTEURS.pause), frais: exposeUn(hex, SELECTEURS.frais) });
}

/* ==========================================================================
 * QUI TIENT LA LIQUIDITE, ET PEUT DONC LA RETIRER
 *
 * JACOB, 9 septembre : achete a 04:18, la piscine videe a 04:23. La position
 * entiere perdue, et c'est ce trade seul qui a coute plus que tout le reste
 * reuni. Aucun controle du contrat ne voit venir ca : le contrat etait
 * parfaitement sain, c'est la LIQUIDITE qui est partie.
 *
 * Sur une paire Uniswap v2, la paire EST le jeton de liquidite. Deux lectures
 * suffisent donc a savoir qui peut la retirer : l'offre totale, et ce qui est
 * envoye a une adresse morte. Une liquidite brulee ne peut plus etre reprise
 * par personne — c'est l'engagement le plus fort qu'un lanceur puisse prendre,
 * et il est verifiable, contrairement a tout ce qu'il ecrit. Une liquidite
 * detenue peut partir a la seconde.
 *
 * ---- POURQUOI UN TRAIT ET PAS UN VETO ----
 *
 * Sur un lancement manuel frais, le lanceur tient sa liquidite : c'est l'etat
 * NORMAL, pas une anomalie. En faire un veto ecarterait presque tout, et on
 * viendrait de mesurer que les barrieres actuelles ont deja raison. On en fait
 * donc un TRAIT : les agents apprennent ce qu'il vaut sur les ombres, comme le
 * reste, et il pese a la hauteur de ce qu'il separe — zero s'il ne separe
 * rien. C'est la meme discipline que partout ailleurs ici : mesurer avant de
 * decider.
 *
 * Un pool v3 ou v4 n'a pas de jeton de liquidite — les positions y sont des
 * NFT — et la lecture le dit au lieu d'inventer une case.
 * ======================================================================== */
const TTL_LP = 30 * 60e3;
const SEL_TOTAL_SUPPLY = '0x18160ddd';
const SEL_BALANCE_OF   = '0x70a08231';
const ADRESSES_MORTES = ['0x000000000000000000000000000000000000dead',
                         '0x0000000000000000000000000000000000000000'];
function motAdresse(a) { return String(a).toLowerCase().replace(/^0x/, '').padStart(64, '0'); }
function grosNombre(hex) {
  if (typeof hex !== 'string' || !/^0x[0-9a-fA-F]*$/.test(hex) || hex.length < 3) return null;
  try { return BigInt(hex); } catch (e) { return null; }
}
async function litLp(t) {
  const c = frais(CACHE.lp, t.addr, TTL_LP); if (c !== null) return c;
  const pool = String(t.pool || '');
  /* Un identifiant de 32 octets est un pool v4 : pas de jeton de liquidite. */
  if (!/^0x[0-9a-fA-F]{40}$/.test(pool))
    return garde(CACHE.lp, t.addr, { vu: false, raison: 'v4 pool: liquidity is an NFT, not a token' });
  let total = null;
  try { total = grosNombre(await rpc('eth_call', [{ to: pool, data: SEL_TOTAL_SUPPLY }, 'latest'])); }
  catch (e) { total = null; }
  /* Un pool v3 ne repond pas a `totalSupply` : ce n'est pas une panne, c'est
     une reponse — il n'a pas de jeton de liquidite non plus. */
  if (total === null)
    return garde(CACHE.lp, t.addr, { vu: false, raison: 'no LP token on this pool (v3, or the node did not answer)' }, 10 * 60e3);
  if (total === 0n)
    return garde(CACHE.lp, t.addr, { vu: false, raison: 'no LP supply at all' });
  let mortes = 0n, lu = 0;
  for (const m of ADRESSES_MORTES) {
    try {
      const b = grosNombre(await rpc('eth_call', [{ to: pool, data: SEL_BALANCE_OF + motAdresse(m) }, 'latest']));
      if (b !== null) { mortes += b; lu++; }
    } catch (e) { /* une lecture ratee laisse la part inconnue */ }
    /* Pas de pause ici : deux `eth_call` minuscules sur le meme noeud, et
       `rpc` espace deja ce qu'il faut espacer. Une pause de plus par achat
       coutait des minutes au banc pour rien. */
  }
  if (!lu) return garde(CACHE.lp, t.addr, { vu: false, raison: 'the node did not answer on the LP holders' }, 10 * 60e3);
  const part = Number(mortes * 10000n / total) / 100;
  return garde(CACHE.lp, t.addr, { vu: true, brulee: Math.round(part * 10) / 10, partielle: lu < ADRESSES_MORTES.length });
}

async function lisOhlcv(pool) {
  const c = frais(CACHE.ohlcv, pool, TTL_OHLCV); if (c !== null) return c;
  try {
    /* ---- DES BOUGIES D'UNE MINUTE, PAS D'UN QUART D'HEURE ----
     * Avec `aggregate=15`, il faut une heure de vie pour obtenir les quatre
     * bougies dont une volatilite a besoin. Nos jetons en ont deux ou trois.
     * Releve : 0 sur 12 utilisables. On payait donc un appel par jeton pour un
     * trait qui ne pouvait JAMAIS etre calcule — et « vola ? » ressemblait a
     * un service en panne alors que c'etait notre demande qui etait absurde.
     * A la minute, le meme jeton devient mesurable des qu'il a quelques
     * minutes, et la fenetre de trente minutes decrit d'ailleurs mieux ce qui
     * nous interesse : la volatilite MAINTENANT. */
    const j = await jsonGT('/pools/' + pool + '/ohlcv/minute?aggregate=1&limit=30');
    const l = ((j.data || {}).attributes || {}).ohlcv_list || [];
    noteService('ohlcv', true);
    if (l.length < 4) return garde(CACHE.ohlcv, pool, { vola: null });
    /* Les bougies arrivent de la plus recente a la plus ancienne : les
       remettre dans l'ordre du temps, sinon les variations sont a l'envers. */
    const f = l.map((x) => nn(x[4])).reverse().filter((x) => x > 0);
    const r = [];
    for (let i = 1; i < f.length; i++) r.push((f[i] - f[i - 1]) / f[i - 1] * 100);
    if (!r.length) return garde(CACHE.ohlcv, pool, { vola: null });
    const m = r.reduce((a, b) => a + b, 0) / r.length;
    const va = Math.sqrt(r.reduce((a, b) => a + (b - m) * (b - m), 0) / r.length);
    return garde(CACHE.ohlcv, pool, { vola: Math.round(va * 100) / 100 });
  } catch (e) { noteService('ohlcv', false, e.message); return garde(CACHE.ohlcv, pool, { vola: null }); }
}

/* Un SECOND avis sur le prix. Il ne dit pas qui se trompe : il dit a quel
   point le marche est mince ou rapide — ce qu'un agent doit savoir avant
   d'entrer. */
/* ==========================================================================
 * UNE POSITION SE COTE DANS SA PISCINE, PAS DANS LA PLUS PROFONDE
 *
 * Cette lecture rendait le prix de la piscine la PLUS LIQUIDE du jeton. Pour
 * choisir un jeton, c'est le bon chiffre. Pour recoter une position ouverte,
 * c'est le mauvais : le miroir, lui, vend dans la piscine ou il a achete —
 * `routeDePosition` s'en tient a celle-la, et c'est cette piscine-la qui
 * fixera ce qu'il touche. Quand un jeton en a deux, le papier mesurait donc
 * un rendement dans une piscine et le miroir encaissait dans une autre.
 *
 * Mesure le 9 septembre : sur les 22 jetons du tour, AUCUN n'a deux piscines
 * — a leur age, ils n'en ont qu'une, et le defaut ne se voit pas. Mais sur
 * MET, un jeton etabli, les deux piscines cotent 0,000565 et 0,001619 : 187 %
 * d'ecart. Un jeton qui recoit une seconde piscine pendant qu'on le tient
 * ferait donc apparaitre, d'un tour a l'autre, un mouvement de prix qui n'a
 * jamais eu lieu — et la coupe de la Sentinelle part a -35 %. Rare, et cher
 * quand ca tombe : la position se vend a perte pour une piscine qu'on ne
 * tradait meme pas.
 *
 * `opt.pool` demande donc la cote D'UNE piscine precise. Si elle n'est plus
 * servie, on retombe sur la plus profonde et on le DIT (`autrePiscine`) :
 * changer de piscine sans le dire, c'est exactement ce qui produisait le
 * faux mouvement. Et cette lecture-la ne va pas dans le cache commun : elle
 * repond a une question particuliere, et le reste de la colonie pose l'autre.
 * ======================================================================== */
async function lisDex(addr, opt) {
  /* `frais` : on veut le cours du MOMENT, pas celui du cache. C'est ce que
     demande une vente — voir la recote des positions dans le tour. */
  const surPiscine = (opt && opt.pool) ? String(opt.pool).toLowerCase() : null;
  /* `sansCache` : ni lu, ni ECRIT. C'est la sonde des jeunes jetons (voir
     `sondeDexJeune`) : ecrire sa reponse rendrait la reprise de la minute 12
     aveugle (un « absent » garde dix minutes) ou lui ferait lire un chiffre
     perime. Une mesure ne doit pas changer ce qu'elle mesure. */
  const sansCache = !!(opt && opt.sansCache);
  const garde2 = (v) => (sansCache ? v : garde(CACHE.dex, addr, v));
  const c = (opt && (opt.frais || sansCache)) ? null : frais(CACHE.dex, addr, TTL_DEX); if (c !== null) return c;
  try {
    const j = await json('https://api.dexscreener.com/latest/dex/tokens/' + addr);
    const p = (j.pairs || []).filter((x) => String(x.chainId || '').toLowerCase() === 'robinhood');
    noteService('dex', true);
    /* Le prix natif de chaque paire, et son facteur en dollars : ce que la
       lecture de chaine (prix_chaine.js) compare et convertit. Aucun appel de
       plus ; eteinte, elle ne retient rien. */
    for (const x of p) {
      try {
        PRIX_CHAINE.noteDex({ pool: x.pairAddress, usd: nn(x.priceUsd), natif: nn(x.priceNative),
          eth: coteEnEth(x.quoteToken ? { sym: x.quoteToken.symbol || '', adr: String(x.quoteToken.address || '').toLowerCase() } : null) === true });
      } catch (e) { /* une observation ne casse jamais une lecture */ }
    }
    if (!p.length) return garde2({ vu: false });
    p.sort((a, b) => nn(b.liquidity && b.liquidity.usd) - nn(a.liquidity && a.liquidity.usd));
    /* La piscine demandee si elle est la, la plus profonde sinon. */
    const voulue = surPiscine ? p.find((x) => String(x.pairAddress || '').toLowerCase() === surPiscine) : null;
    const q = voulue || p[0], i = q.info || {}, bt = q.baseToken || {};
    /* Une cote sur une piscine nommee ne remplace pas la cote du jeton dans le
       cache commun : deux questions differentes, deux reponses differentes. */
    const range = (v) => (surPiscine ? v : garde2(v));
    /* ---- IL EN DIT BEAUCOUP PLUS QU'UN PRIX ----
     * Cette reponse porte le pool, l'age, la liquidite, les compteurs d'achats
     * et les reseaux sociaux. Tant qu'on n'en lisait que le prix, retrouver un
     * jeton a partir de sa seule adresse — ce que rendent les deux flux de
     * DexScreener — demandait un appel de plus. Tout est deja la. */
    return range({
      vu: true, prix: nn(q.priceUsd), pools: p.length,
      /* Vrai quand la piscine demandee n'est plus servie : le prix vient d'une
         AUTRE, et un rendement calcule dessus ne dit pas ce que la position
         vaut. Celui qui a pose la question doit pouvoir refuser la reponse. */
      autrePiscine: !!(surPiscine && !voulue),
      socials: (i.socials || []).length + (i.websites || []).length,
      /* Les liens eux-memes, pas seulement leur nombre : « affiche les reseaux
         s'il y en a ». Bornes, et on ne garde que http(s) — une reponse de
         service ne doit pas pouvoir poser un `javascript:` dans la page. */
      liens: []
        .concat((i.socials || []).map((x) => ({ type: String(x.type || 'lien').slice(0, 12),
                                                url: String(x.url || '') })))
        .concat((i.websites || []).map((x) => ({ type: 'site', url: String(x.url || '') })))
        .filter((x) => /^https?:\/\//i.test(x.url)).slice(0, 5),
      pool: q.pairAddress || null, sym: bt.symbol || '', nom: bt.name || '',
      quote: q.quoteToken ? { sym: String(q.quoteToken.symbol || '').slice(0, 12),
                              adr: String(q.quoteToken.address || '').toLowerCase() } : null,
      logo: urlImage(i.imageUrl),
      /* Idem : la liquidite non servie reste `null`, elle ne devient pas zero. */
      liq: (q.liquidity && q.liquidity.usd !== undefined && q.liquidity.usd !== null) ? nn(q.liquidity.usd) : null,
      mc: nn(q.fdv) || nn(q.marketCap),
      cree: q.pairCreatedAt || null,
      tx: q.txns || {}, vol: { m5: nn((q.volume || {}).m5), h1: nn((q.volume || {}).h1),
                               h6: nn((q.volume || {}).h6), h24: nn((q.volume || {}).h24) },
      ch_m5: nn((q.priceChange || {}).m5), ch_h1: nn((q.priceChange || {}).h1),
      ch_h6: nn((q.priceChange || {}).h6),
    });
  } catch (e) { noteService('dex', false, e.message); return garde2({ vu: false }); }
}

/* ---- CE QUE LA CHAINE SAIT, ET QUE PERSONNE D'AUTRE NE SAIT ----
 * Sur un jeton de sept minutes, GoPlus n'a pas encore indexe. Les blocs, eux,
 * contiennent deja tout : qui detient quoi, en soldant les transferts. Ce
 * n'est pas une estimation, c'est une somme — et quand elle contredit un
 * service, c'est elle qui a raison. */
async function lisChaine(addr, minutes, pool) {
  const c = frais(CACHE.chaine, addr, TTL_CHAINE); if (c !== null) return c;
  try {
    const bloc = await blocCourant();
    /* ---- LA PLAGE DEMANDEE, ET CELLE QUI SUFFIT ----
     * `besoin` couvre exactement la vie du jeton ; la marge est une securite,
     * parce que la date de creation du pool peut retarder sur le deploiement
     * du contrat. Mais la marge n'est pas gratuite : elle poussait un jeton de
     * douze minutes au-dela des dix mille blocs du noeud de secours, qui
     * n'etait alors plus candidat — et quand l'officiel saturait, on ne lisait
     * plus rien du tout.
     * On essaie donc la plage avec marge, puis, si elle echoue, la plage qui
     * couvre TOUT DE MEME la vie entiere du jeton. Ce n'est pas une lecture
     * partielle : dix mille blocs valent dix-sept minutes de cette chaine, et
     * si le jeton est plus jeune que ca, tout y est. Une lecture amputee, elle,
     * donnerait de faux comptes de porteurs — pire que « inconnu ». */
    const besoin = (minutes > 0 && minutes < 300)
      ? Math.ceil(minutes * 60 / BLOC_SECONDES) : BLOCS_HEURE;
    const plages = [Math.min(BLOCS_PLAFOND, besoin + 6000)];
    if (besoin < 9000 && plages[0] > 10000) plages.push(10000);
    let logs = null, derniere = null;
    for (const large of plages) {
      try {
        /* `large` blocs, LES DEUX BOUTS COMPRIS : c'est ainsi que le noeud
           compte, et c'est ainsi que `plageDe` compte desormais. Voir la note
           au-dessus de `plageDe` : un bloc de trop a suffi a rendre le noeud
           de secours inutile 377 fois sur 377. */
        logs = await rpc('eth_getLogs', [{
          address: addr, topics: [SUJET_TRANSFERT],
          fromBlock: '0x' + Math.max(0, bloc - large + 1).toString(16), toBlock: '0x' + bloc.toString(16) }]);
        break;
      } catch (e) { derniere = e; }
    }
    if (logs === null) {
      /* ---- TROP DE TRANSFERTS N'EST PAS « ILLISIBLE » ----
       * « logs matched by query exceeds limit of 10000 » : le noeud officiel
       * refuse de rendre plus de dix mille lignes. Mesure le 6 septembre, c'est
       * le motif de 28 sondes sur 42 — et ca ne tombe que sur les jetons qui
       * ont plus de dix mille transferts dans leur vie, c'est-a-dire les plus
       * actifs du flux. Les rendre « inconnu » les ecartait pour la raison
       * inverse de ce qu'ils sont. On ne compte pas les porteurs — on ne les
       * a pas lus, et on ne les invente pas — mais on SAIT une chose vraie :
       * il y a foule. C'est une case, et les agents en apprendront la valeur. */
      const msgF = String((derniere && derniere.message) || '');
      /* Le noeud officiel : « exceeds limit of 10000 ». Alchemy : « a cap of
         10K logs in the response ». La meme chose, deux phrases — lues par
         `fouleDe`, la meme fonction que `rpc`. */
      const nf = (derniere && derniere.foule) || fouleDe(msgF);
      if (nf) {
        compte('chaineFoule');
        return garde(CACHE.chaine, addr, {
          vu: true, montantsLus: false, foule: nf,
          transferts: null, recepteurs: null, porteurs: null, personne: false, top: null,
          plusGros: null, cobayes: [], infra: 0, participants: null, infraAdresses: [], brule: null,
        });
      }
      throw derniere || new Error('logs illisibles');
    }
    /* ---- ZERO TRANSFERT N'EST PAS « PERSONNE NE LE GARDE » ----
     *
     * `minutes` est l'age de la PISCINE, pas du jeton : c'est
     * `pool_created_at` que rendent les flux. Un contrat peut vivre des heures
     * avant qu'on lui ouvre un marche — et la fenetre, taillee sur la piscine,
     * tombe alors entierement APRES ses transferts.
     *
     * Mesure faite a la main sur trois candidats du tour en cours :
     *
     *   CATALYSTANCH  « 3 min »   fenetre 7 783 blocs :   0 transferts
     *                             fenetre 200 000     :   4 transferts
     *   MAGATARD      « 3 min »   fenetre 7 783 blocs :   0 transferts
     *                             fenetre 200 000     :  91 transferts
     *   POOU          « 82 min »  fenetre 54 713      : 340 transferts
     *                             fenetre 200 000     : 737 transferts
     *
     * Le compte rendu, lui, restait honnete : sans montant lu, `porteurs` et
     * `top` sortent `null`, et `personne` exige d'avoir vu au moins un
     * transfert. Rien n'est donc INVENTE — mais tout revient « inconnu », et
     * l'inconnu coute des points a chaque fois. Un jeton parfaitement lisible
     * etait note comme un jeton illisible, systematiquement, parce qu'on avait
     * regarde au mauvais endroit. C'est la moitie de la phrase que l'alerte
     * repete depuis des jours : « chaque refus rend inconnu un jeton qu'on
     * aurait pu juger » — sauf qu'ici le noeud n'avait rien refuse.
     *
     * On relit donc large avant de conclure. Le cout est borne — une lecture
     * de plus, seulement quand la premiere n'a RIEN rendu — et le noeud sert
     * cette plage sans broncher : la requete porte l'adresse du jeton, donc
     * elle rend quelques dizaines de lignes, pas des milliers. */
    if (!logs.length && plages[0] < BLOCS_PLAFOND) {
      try {
        const large = await rpc('eth_getLogs', [{
          address: addr, topics: [SUJET_TRANSFERT],
          fromBlock: '0x' + Math.max(0, bloc - BLOCS_PLAFOND + 1).toString(16),
          toBlock: '0x' + bloc.toString(16) }]);
        if (large && large.length) {
          compte('fenetreElargie');
          logs = large;
        }
      } catch (e) { /* la fenetre etroite reste ce qu'on a ; elle est vide, et on le dira */ }
    }
    const solde = {}, recus = {}, contreparties = {}, envoyeurs = {}, receveurs = {};
    let brules = 0, total = 0, lus = 0;
    const lie = (a, b) => { (contreparties[a] || (contreparties[a] = new Set())).add(b); };
    const adr = (t) => ('0x' + String(t || '').slice(26)).toLowerCase();
    for (const l of (logs || [])) {
      const de = adr(l.topics[1]), vers = adr(l.topics[2]);
      /* Le montant n'est pas toujours dans `data` : certains contrats
         l'INDEXENT, et il arrive alors dans `topics[3]`. Ne lire que `data`
         rendait « zero porteur » — pas une lecture ratee, une conclusion
         FAUSSE. Trois jetons sur six mesures tombaient dedans. */
      const brut = (l.data && l.data !== '0x') ? l.data : (l.topics.length > 3 ? l.topics[3] : null);
      let v = 0;
      if (brut) { try { v = Number(BigInt(brut)); lus++; } catch (e) { v = 0; } }
      if (!isFinite(v)) v = 0;
      solde[de] = (solde[de] || 0) - v;
      solde[vers] = (solde[vers] || 0) + v;
      recus[vers] = 1;
      lie(de, vers); lie(vers, de);
      envoyeurs[de] = 1; receveurs[vers] = 1;
      if (de === ZERO) total += v;
      if (vers === ZERO || vers === MORT) brules += v;
    }
    /* ---- « REGARDE HOLDERSCAN, COMPRENDS CE QU'EST UN CONTRAT, UNE ADRESSE
     *      BURN, QUE TU ANALYSES MIEUX » ----
     *
     * Trois familles d'adresses apparaissent dans les transferts et ne sont
     * PAS des porteurs. Les compter fausse la concentration dans les deux
     * sens : soit on rejette un jeton sain parce qu'une piscine « tient 80 % »,
     * soit on accepte un jeton captif parce que le vrai gros porteur est noye.
     *
     *   1. Les adresses de destruction. Pas seulement 0x0 et 0xdead : les
     *      contrats brulent aussi vers 0x…0001 et quelques autres petites
     *      valeurs. Ce qui part la n'existe plus.
     *   2. LE CONTRAT DU JETON LUI-MEME. Ce qui lui est renvoye est
     *      generalement bloque — taxes accumulees, part reservee. Ce n'est
     *      detenu par personne.
     *   3. Les PISCINES et les routeurs. Un jeton a souvent plusieurs pools :
     *      on n'en connait qu'un a ce stade, et les autres se comptaient comme
     *      d'enormes porteurs. On ne les devine pas — on les RECONNAIT a leur
     *      forme : une piscine echange avec presque tout le monde, alors qu'un
     *      porteur echange avec une ou deux contreparties. Une adresse qui a
     *      traite avec au moins 40 % des participants, et qui a la fois recu et
     *      envoye, fait le marche ; elle ne le detient pas.
     */
    const p = String(pool || '').toLowerCase();
    const brulures = new Set([ZERO, MORT, String(addr).toLowerCase(), p]);
    for (let i = 1; i <= 9; i++) brulures.add('0x' + String(i).padStart(40, '0'));
    const participants = Object.keys(contreparties).length;
    const seuilPiscine = Math.max(4, Math.ceil(participants * 0.4));
    const infrastructure = [];
    let circ = 0, mx = 0, np = 0, gros = null;
    const detenteurs = [];
    for (const a in solde) {
      if (brulures.has(a)) continue;
      const v = solde[a];
      if (v <= 0) continue;
      const cp = contreparties[a] ? contreparties[a].size : 0;
      if (cp >= seuilPiscine && envoyeurs[a] && receveurs[a]) { infrastructure.push(a); continue; }
      circ += v; np++;
      detenteurs.push({ a, v });
      if (v > mx) { mx = v; gros = a; }
    }
    /* De vraies adresses qui detiennent vraiment : ce sont elles qui serviront
       de cobayes a l'epreuve de vente. On evite le plus gros — souvent le
       deployeur, parfois le seul a qui le contrat laisse tout faire. */
    detenteurs.sort((x, y) => y.v - x.v);
    const cobayes = detenteurs.slice(1, 4).map((x) => x.a);
    /* ---- « PERSONNE NE DETIENT » N'EST PAS « JE NE SAIS PAS » ----
     * Releve sur deux jetons reels de deux minutes : soixante et un transferts,
     * trente adresses, et TOUTES a zero net — la piscine tenait la totalite de
     * l'emission. La lecture etait parfaite ; c'est le compte rendu qui mentait,
     * parce qu'un circulant nul sortait « inconnu ». Or l'inconnu coute quatre
     * points, tandis que « trente adresses ont touche le jeton et aucune ne l'a
     * garde » devrait fermer la porte. On separe donc les deux : `montantsLus`
     * dit si on a su lire, `personne` dit ce qu'on a lu. */
    const su = lus > 0;
    return garde(CACHE.chaine, addr, {
      vu: true, montantsLus: su,
      transferts: (logs || []).length, recepteurs: Object.keys(recus).length,
      porteurs: su ? np : null,
      personne: su && np === 0 && (logs || []).length > 0,
      top: (su && circ > 0) ? Math.round(mx / circ * 1000) / 10 : null,
      plusGros: gros, cobayes,
      /* Ce qu'on a ecarte, et pourquoi : sans ca, « 12 porteurs » est un
         chiffre qu'on ne peut pas contester. */
      infra: infrastructure.length, participants,
      /* Et QUI fait le marche, pas seulement combien : quand la piscine n'a
         pas d'adresse — un identifiant Uniswap V4 —, c'est vers l'une de ces
         adresses-la que le Cobaye essaiera la sortie. Voir `cibleDeVente`. */
      infraAdresses: infrastructure.slice(0, 3),
      brule: (su && total > 0) ? Math.round(brules / total * 1000) / 10 : null,
    });
  } catch (e) { return garde(CACHE.chaine, addr, { vu: false }); }
}


/* ==========================================================================
 * LES DEUX AUTRES FLUX DE JETONS NEUFS
 *
 * « Que ce soit DexScreener ou GMGN pour l'agent Scout, qu'il y ait plusieurs
 *   sources de tokens, plus à analyser. »
 *
 * GMGN a ete essaye et il est inutilisable depuis un serveur : 403 Cloudflare,
 * y compris sur ethereum — c'est de la protection anti-robot, pas une absence
 * de la chaine 4663. Il est nomme dans `HORS_SERVICE` plutot que passe sous
 * silence, pour qu'on ne le re-essaie pas dans six mois.
 *
 * DexScreener, lui, sert DEUX flux qui marchent, et ils ne ramenent pas la
 * meme population que les nouveaux pools de GeckoTerminal :
 *
 *   - les PROFILS : des jetons dont quelqu'un a pris la peine de remplir la
 *     fiche. Releve : quinze jetons de la chaine 4663, ages de 8 a 133
 *     minutes, tous avec au moins un reseau social. C'est un signal en soi.
 *   - les POUSSES : des jetons dont quelqu'un a PAYE la mise en avant. Signal
 *     ambigu — l'argent depense n'est pas de la qualite — et c'est justement
 *     pour ca que la colonie doit l'apprendre au lieu qu'on en decide ici. Le
 *     trait `origine` est fait pour ca.
 *
 * Ces deux flux rendent des ADRESSES, pas des pools : on retrouve le pool par
 * DexScreener, qu'on interroge de toute facon.
 * ======================================================================== */
async function lisFluxDex(quoi) {
  const url = quoi === 'profils'
    ? 'https://api.dexscreener.com/token-profiles/latest/v1'
    /* ---- LE TOP DES BOOSTS, MESURE AVANT D'ETRE BRANCHE ----
     * Releve du 10 septembre sur la chaine 4663 : les profils servent 10 jetons,
     * les boosts recents 12, et le TOP des boosts 15 — dont DOUZE que les deux
     * autres ne servent pas. C'est la seule liste gratuite qui restait.
     * Ce qu'elle sert est vieux, et c'est structurel : pour etre en tete des
     * boosts, un jeton doit avoir eu le temps d'en accumuler. Le plus jeune des
     * douze avait 394 minutes, le plafond d'achat est a 360. Elle n'apporte donc
     * AUCUN achat — elle apporte de quoi juger le plafond, ce qui n'existait
     * nulle part ailleurs. Voir `OBS_PAR_TOUR`. */
    : quoi === 'boostsTop'
    ? 'https://api.dexscreener.com/token-boosts/top/v1'
    : 'https://api.dexscreener.com/token-boosts/latest/v1';
  try {
    const d = await json(url);
    const l = Array.isArray(d) ? d : [d];
    noteService(quoi, true);
    return l.filter((x) => x && String(x.chainId || '').toLowerCase() === 'robinhood'
                        && /^0x[0-9a-f]{40}$/i.test(String(x.tokenAddress || '')))
            .map((x) => String(x.tokenAddress).toLowerCase());
  } catch (e) { noteService(quoi, false, e.message); return []; }
}

/* Une adresse seule ne suffit pas : il faut son pool, son prix, son age et sa
   liquidite pour la mettre dans le meme moule que les autres. DexScreener les
   porte tous, et c'est un seul appel. */
async function jetonDepuisDex(addr, origine) {
  const d = await lisDex(addr);
  if (!d.vu || !(d.prix > 0) || !d.pool) return null;
  return {
    addr, sym: (d.sym || '?').toUpperCase().slice(0, 12), nom: (d.nom || '').slice(0, 28),
    pool: d.pool, origine, logo: d.logo || null,
    prix: d.prix, mc: d.mc || 0, liq: d.liq || 0, quote: d.quote || null,
    minutes: d.cree ? (Date.now() - d.cree) / 60000 : null,
    cree: d.cree ? new Date(d.cree).toISOString() : null,
    tx: d.tx || {}, vol: d.vol || {},
    ch_m5: d.ch_m5 || 0, ch_h1: d.ch_h1 || 0, ch_h6: d.ch_h6 || 0,
    dex: d,   /* deja lu : le service ne sera pas rappele pour lui */
  };
}

/* ==========================================================================
 * LES TRADES, UN PAR UN
 *
 * C'est la source la plus riche des trois nouvelles, et la seule qui reponde a
 * une question qu'aucune autre ne pose : QUI achete. Un jeton peut afficher
 * quarante achats en une heure et n'avoir qu'un seul portefeuille derriere,
 * qui achete et revend a lui-meme pour fabriquer un graphique. Les compteurs
 * agreges — ceux du flux des pools — sont incapables de le voir : ils comptent
 * des transactions, pas des personnes.
 * ======================================================================== */
async function lisTrades(pool) {
  const c = frais(CACHE.trades, pool, TTL_TRADES); if (c !== null) return c;
  try {
    const j = await jsonGT('/pools/' + pool + '/trades?trade_volume_in_usd_greater_than=0');
    const l = (j.data || []).map((x) => x.attributes || {});
    noteService('trades', true);
    if (!l.length) return garde(CACHE.trades, pool, { vu: true, n: 0, acheteurs: 0, vendeurs: 0,
                                                      partDuPlusGros: 0, moyen: 0, volume: 0 });
    const parPortefeuille = {};
    let volume = 0, ach = 0;
    const acheteurs = new Set(), vendeurs = new Set();
    for (const a of l) {
      const v = nn(a.volume_in_usd);
      const qui = String(a.tx_from_address || '').toLowerCase();
      volume += v;
      if (qui) parPortefeuille[qui] = (parPortefeuille[qui] || 0) + v;
      if (String(a.kind) === 'buy') { ach++; if (qui) acheteurs.add(qui); }
      else if (qui) vendeurs.add(qui);
    }
    let gros = 0;
    for (const k in parPortefeuille) if (parPortefeuille[k] > gros) gros = parPortefeuille[k];
    return garde(CACHE.trades, pool, {
      vu: true, n: l.length, achats: ach, acheteurs: acheteurs.size, vendeurs: vendeurs.size,
      portefeuilles: Object.keys(parPortefeuille).length,
      /* Les acheteurs eux-memes, pour les juger au resultat du jeton (portefeuilles.js). */
      quiAchete: PF.acheteursDe(l),
      volume: Math.round(volume * 100) / 100,
      moyen: l.length ? Math.round(volume / l.length * 100) / 100 : 0,
      partDuPlusGros: volume > 0 ? Math.round(gros / volume * 1000) / 10 : 0,
    });
  } catch (e) { noteService('trades', false, e.message); return garde(CACHE.trades, pool, { vu: false }); }
}

/* ==========================================================================
 * LA MEMOIRE : COMBIEN DE FOIS, COMBIEN EN MOYENNE, ET A QUEL POINT CA VARIE
 *
 * Une case retenait `{n, s}` : le nombre d'observations et leur somme. C'est
 * assez pour une moyenne, et ce n'est pas assez pour savoir si cette moyenne
 * veut dire quelque chose. « top 15-30 % rend +5 % en moyenne » peut vouloir
 * dire deux choses tres differentes : neuf resultats autour de +5 %, ou bien
 * quatre a +40 % et cinq a -25 %. Dans le premier cas la case predit ; dans le
 * second elle ne predit rien du tout, et s'y fier est pire que ne rien savoir.
 *
 * On garde donc aussi `s2`, la somme des carres. C'est de la que sort l'ecart
 * type — et c'est lui qui declenche la naissance d'un specialiste : une case
 * tres observee mais tres dispersee est une case coupee au mauvais endroit.
 * ======================================================================== */
/* ---- UNE MEMOIRE PLUS GRANDE DOIT AUSSI ETRE PLUS RECENTE ----
 *
 * DEMANDE : « une memoire plus grande ». Garder plus longtemps, seul, rend un
 * agent PLUS bete, pas moins : un marche de la semaine derniere pese alors
 * autant qu'hier, et sur ces jetons-la une semaine est une ere. La memoire
 * grandit donc dans les deux sens a la fois — on retient beaucoup plus de
 * cases (voir SURV_MAX), et chaque case s'estompe.
 *
 * L'estompage est une demi-vie : au bout de MEMOIRE_DEMIVIE_J jours, une
 * observation compte pour moitie. Rien n'est efface — c'est le POIDS qui
 * baisse, donc le compte, donc la confiance. Une lecon vieille de deux mois
 * ne disparait pas de l'ecran ; elle cesse simplement de decider seule.
 *
 * Applique paresseusement, a la lecture comme a l'ecriture, et jamais quand
 * l'ecart est infime (moins d'un millieme) : sinon deux apprentissages a la
 * suite dans la meme seconde feraient d'un compte de dix un 9,999999, et un
 * compte entier vaut mieux qu'un compte juste a l'epsilon pres.
 *
 * Zero desactive : `MEMOIRE_DEMIVIE_J=0` rend la memoire d'avant, entiere et
 * sans oubli. C'est un reglage, pas une conviction. */
const MEMOIRE_DEMIVIE_J = nEnv('MEMOIRE_DEMIVIE_J', 21);
function fane(c) {
  if (!c || !(MEMOIRE_DEMIVIE_J > 0)) return c;
  const now = Date.now();
  if (!c.maj) { c.maj = now; return c; }
  const j = (now - c.maj) / 86400000;
  if (!(j > 0)) return c;
  const f = Math.pow(0.5, j / MEMOIRE_DEMIVIE_J);
  if (!(f < 0.999)) return c;   /* rien de mesurable : on ne touche pas au compte */
  c.n *= f; c.s *= f; c.s2 *= f; c.maj = now;
  return c;
}
/* ==========================================================================
 * LES MOTS QUI SORTENT VERS L'ECRAN
 *
 * « Beaucoup d'anglophones vont regarder, il y a beaucoup trop de mots
 *   anglais et francais melanges. »
 *
 * La page est en anglais par defaut. Tout ce que ce fichier envoyait etait en
 * francais : les cases apprises, les refus, les missions. Un visiteur
 * anglophone voyait donc de l'anglais autour de donnees francaises — pire
 * que l'une ou l'autre langue seule.
 *
 * ---- POURQUOI ON NE RENOMME PAS LES CASES ----
 *
 * Un libelle de case EST une cle de memoire. `memCase(agent, trait, libelle)`
 * range des semaines d'apprentissage sous « liq 1-5k », « code inconnu »,
 * « concentration inconnue ». Renommer a la source rendrait chaque case
 * orpheline : la colonie paraitrait n'avoir jamais rien appris, et pas une
 * erreur n'apparaitrait a l'ecran pour le dire.
 *
 * On traduit donc A LA SORTIE, et seulement la. C'est sans perte parce qu'une
 * case est une ENUMERATION FIXE — pas une phrase avec des chiffres dedans.
 * Traduire « liq 1-5k » ne reecrit rien ; retraduire « trop jeune (2 min) :
 * on le reprend a 15 min » en reecrirait une, et une phrase reecrite n'est
 * plus ce que la colonie a dit. Ces phrases-la sont donc rendues en anglais A
 * LA SOURCE, la ou elles sont formees.
 *
 * ---- ET LA TABLE EST VERIFIEE, PAS SUPPOSEE ----
 *
 * Les 93 libelles ont ete recoltes en faisant passer des jetons couvrant
 * toutes les branches de la table des traits, pas recopies a la main. L'essai
 * refait cette recolte et exige que chacun ait sa traduction : un libelle
 * ajoute demain sans sa ligne ici fera echouer l'essai, pas l'ecran.
 * ======================================================================== */
const MOTS = {
  /* pons : ces libelles sont deja en anglais, ils se traduisent par eux-memes */
  'not from pons': 'not from pons', 'pons graduate': 'pons graduate',
  'not from a launchpad': 'not from a launchpad', 'secretpad launch': 'secretpad launch', 'hood.fun graduate': 'hood.fun graduate',
  'no launchpad record': 'no launchpad record', 'launcher unknown': 'launcher unknown',
  'launcher: first launch': 'launcher: first launch', 'launcher: 2-3 launches': 'launcher: 2-3 launches', 'launcher: 4+ launches': 'launcher: 4+ launches',
  'graduated <15 min ago': 'graduated <15 min ago', 'graduated 15-60 min ago': 'graduated 15-60 min ago',
  'graduated 1-6 h ago': 'graduated 1-6 h ago', 'graduated >6 h ago': 'graduated >6 h ago',
  'graduated in <30 min': 'graduated in <30 min', 'graduated in 30 min-6 h': 'graduated in 30 min-6 h',
  'graduated in >6 h': 'graduated in >6 h',
  'launcher: first graduation': 'launcher: first graduation', 'launcher: 2-3 graduations': 'launcher: 2-3 graduations',
  'launcher: 4+ graduations': 'launcher: 4+ graduations',
  'launcher bought nothing': 'launcher bought nothing', 'launcher bought <0.05 ETH': 'launcher bought <0.05 ETH',
  'launcher bought 0.05-0.5 ETH': 'launcher bought 0.05-0.5 ETH', 'launcher bought >0.5 ETH': 'launcher bought >0.5 ETH',
  /* age */
  'age ?': 'age ?', 'ne de <10 min': 'born <10 min ago', '10-30 min': '10-30 min',
  '30 min-2 h': '30 min-2 h', '2-6 h': '2-6 h',
  /* liquidite */
  'liq<1k': 'pool <$1k', 'liq 1-5k': 'pool $1-5k', 'liq 5-25k': 'pool $5-25k',
  'liq 25-100k': 'pool $25-100k', 'liq>100k': 'pool >$100k',
  /* capitalisation */
  'mc <10k': 'cap <$10k', 'mc 10-25k': 'cap $10-25k', 'mc 25-50k': 'cap $25-50k',
  'mc 50-100k': 'cap $50-100k', 'mc 100-500k': 'cap $100-500k', 'mc 0,5-5M': 'cap $0.5-5M',
  'mc >5M': 'cap >$5M',
  /* anciennes tranches (profils deja en memoire avant le 12/09/2026) */
  'mc <50k': 'cap <$50k', 'mc 50-500k': 'cap $50-500k',
  /* elan */
  '5m <-5%': '5m <-5%', '5m -5-0%': '5m -5-0%', '5m 0-5%': '5m 0-5%',
  '5m 5-20%': '5m 5-20%', '5m >20%': '5m >20%',
  /* pression acheteuse */
  'vendeurs devant': 'sellers ahead', 'equilibre': 'balanced',
  'acheteurs devant': 'buyers ahead', 'achats massifs': 'heavy buying',
  /* traders uniques */
  '<20 traders/h': '<20 traders/h', '20-100/h': '20-100/h', '100-500/h': '100-500/h',
  '>500/h': '>500/h',
  /* acceleration */
  'ca retombe': 'fading', 'stable': 'steady', 'ca accelere': 'accelerating',
  'explosion': 'exploding',
  /* origine */
  'trouve par pools': 'found via pools', 'trouve par profils': 'found via profiles',
  'trouve par recherche': 'found via search', 'trouve par soumis': 'submitted by a player',
  /* conseiller */
  /* Les trois valeurs que le Conseiller peut rendre sont bornees dans le code
     (`['favorable','reserve','defavorable']`) — pas devinees ici. « prudent »
     n'existe pas : c'est ce que j'avais suppose, et c'est la donnee du serveur
     qui a dit « reserve ». Il reste dans la table au cas ou une ancienne case
     le porte encore. */
  'conseiller favorable': 'advisor: favourable', 'conseiller reserve': 'advisor: cautious',
  'conseiller prudent': 'advisor: cautious', 'conseiller defavorable': 'advisor: against',
  'conseiller non consulte': 'advisor not asked',
  /* epreuve de vente */
  'sortie non testee': 'exit not tested', 'sortie non testable': 'exit not testable',
  'sortie simulee OK': 'exit simulated OK', 'sortie bloquee': 'exit blocked',
  /* qui tient la liquidite */
  'liquidite non lue': 'LP not read', 'pas de jeton de liquidite': 'no LP token (v3/v4 pool)',
  'liquidite brulee': 'LP burned', 'liquidite a moitie brulee': 'LP half burned',
  'liquidite detenue': 'LP still held — it can be pulled',
  /* taxes */
  'taxe inconnue': 'tax unknown', 'aucune taxe': 'no tax', 'taxe <=10%': 'tax <=10%',
  'taxe >10%': 'tax >10%',
  /* code du contrat */
  'code inconnu': 'code unknown', 'code non verifie': 'code unverified',
  'code verifie': 'code verified',
  /* le bytecode lu sur la chaine */
  'code illisible': 'bytecode unread',
  'code : peut emettre': 'bytecode: can mint', 'code : sans emission': 'bytecode: no mint',
  'code : liste noire': 'bytecode: has a blacklist', 'code : sans liste noire': 'bytecode: no blacklist',
  'code : pausable': 'bytecode: can pause transfers', 'code : sans pause': 'bytecode: no pause',
  'code : frais reglables': 'bytecode: fee setter', 'code : frais fixes': 'bytecode: no fee setter',
  /* pouvoirs du proprietaire */
  'pouvoirs ?': 'owner powers ?', 'mint + proxy': 'mint + proxy',
  'emission possible': 'can mint', 'contrat proxy': 'proxy contract',
  'aucun pouvoir': 'no owner powers',
  /* concentration */
  'personne ne garde': 'nobody holds', 'concentration inconnue': 'concentration unknown',
  'foule >10k transferts': 'crowd: >10k transfers', 'foule : trop de transferts': 'crowd: too many transfers to count',
  'top <5%': 'top <5%', 'top 5-15%': 'top 5-15%', 'top 15-30%': 'top 15-30%',
  'top 30-50%': 'top 30-50%', 'top >50%': 'top >50%',
  /* porteurs */
  '<10 porteurs': '<10 holders', '10-30': '10-30 holders', '30-100': '30-100 holders',
  '100-500': '100-500 holders', '>500 porteurs': '>500 holders',
  '<100 det': '<100 holders', '100-1k det': '100-1k holders', '1k-10k det': '1k-10k holders',
  '>10k det': '>10k holders', 'porteurs inconnus': 'holders unknown',
  /* part brulee */
  'rien brule': 'nothing burned', '<50% brule': '<50% burned',
  '50-90% brule': '50-90% burned', '>90% brule': '>90% burned',
  'brule inconnu': 'burn unknown',
  /* flux de trades */
  'flux inconnu': 'trades unknown', 'trop peu de trades': 'too few trades',
  'volume reparti': 'volume spread', 'un gros portefeuille': 'one large wallet',
  'un portefeuille domine': 'one wallet dominates', 'un seul fait tout': 'one wallet does it all',
  /* acheteurs uniques */
  'acheteurs ?': 'buyers ?', '<3 acheteurs': '<3 buyers', '3-8 acheteurs': '3-8 buyers',
  '8-20 acheteurs': '8-20 buyers', '>20 acheteurs': '>20 buyers',
  /* taille des tickets */
  'tailles ?': 'ticket size ?', 'tickets <$20': 'tickets <$20',
  'tickets $20-100': 'tickets $20-100', 'tickets $100-500': 'tickets $100-500',
  'tickets >$500': 'tickets >$500',
  /* pools */
  'pools ?': 'pools ?', '1 pool': '1 pool', '2-3 pools': '2-3 pools', '>=4 pools': '>=4 pools',
  /* accord entre sources */
  'une seule source': 'single source', 'prix concordants': 'prices agree',
  'ecart <2%': 'gap <2%', 'ecart 2-6%': 'gap 2-6%', 'ecart >6%': 'gap >6%',
  /* reseaux */
  'reseaux ?': 'socials ?', 'aucun reseau': 'no socials', '1-2 reseaux': '1-2 socials',
  '3+ reseaux': '3+ socials',
  /* volatilite */
  'vola ?': 'volatility ?', 'calme': 'calm', 'vola 2-5%': 'volatility 2-5%',
  'vola 5-12%': 'volatility 5-12%', 'vola >12%': 'volatility >12%',

  /* ---- ET CEUX QUI APPRENNENT DE LEUR PROPRE TRAVAIL ----
   * La Sentinelle, le Promoteur, le Banquier et le Closer n'ont pas de traits
   * de jeton : leurs cases viennent de `casSentinelle`, `casPromoteur`,
   * `casSortie`, du regime de caisse et de la duree de tenue. Elles sont donc
   * ABSENTES de la table des traits — et la recolte qui parcourt cette table
   * ne pouvait pas les voir. Elles s'affichent pourtant sur la meme page, et
   * ce sont des cles de memoire comme les autres. */
  /* la Sentinelle : ou en est le prix, et ou en est la piscine */
  'effondre': 'collapsed', 'en baisse': 'falling', 'a plat': 'flat',
  'en hausse': 'rising', 'envole': 'flying',
  'piscine ?': 'pool ?', 'piscine divisee par 2': 'pool halved',
  'piscine en baisse': 'pool shrinking', 'piscine stable': 'pool steady',
  'piscine qui grossit': 'pool growing',
  /* le Promoteur : le gain courant, et la note d'entree */
  'en perte': 'in loss', 'a peine positive': 'barely positive',
  '+10-30%': '+10-30%', '+30-80%': '+30-80%', '+80% et plus': '+80% and up',
  'note 55-60': 'score 55-60', 'note 60-70': 'score 60-70',
  'note 70-85': 'score 70-85', 'note 85+': 'score 85+',
  /* la Sentinelle, encore : a quel palier le gain a ete pris */
  'sol coupe': 'floor cut', 'dernier palier': 'last rung reached', 'arret suiveur': 'trailing stop',
  'gain pris a +20-35%': 'gain taken at +20-35%', 'gain pris a +35-60%': 'gain taken at +35-60%',
  'gain pris a +60-120%': 'gain taken at +60-120%', 'gain pris a +120%': 'gain taken at +120%',
  /* le Banquier : le regime de caisse */
  'autour du depart': 'around the start', 'au-dessus': 'above it',
  'sous le depart': 'below the start', 'en creux': 'in a trough',
};

/* Une case croisee (« ne de <10 min × mc <50k ») se traduit part par part :
   c'est le specialiste qui les fabrique, et sa cle garde le meme separateur. */
function enMots(v) {
  if (typeof v !== 'string' || !v) return v;
  if (MOTS[v] !== undefined) return MOTS[v];
  /* ---- LES CASES QUI PORTENT UN NOMBRE ----
   * « 0e prolongation », « 2e prolongation » : le nombre fait partie de la
   * cle, donc il ne peut pas y avoir une ligne par valeur dans la table. Un
   * motif, et il rend le meme nombre — on ne traduit que les mots autour. */
  const pro = /^(\d+)e prolongation$/.exec(v);
  if (pro) return pro[1] === '0' ? 'never extended' : 'extended ' + pro[1] + 'x';
  if (v.indexOf(' \u00d7 ') >= 0)
    return v.split(' \u00d7 ').map((x) => (MOTS[x.trim()] !== undefined ? MOTS[x.trim()] : x.trim()))
            .join(' \u00d7 ');
  return v;
}

function memLit(a, t, v) {
  const m = E.memoire;
  const c = (m[a] && m[a][t] && m[a][t][v]) || null;
  return c ? fane(c) : null;
}
function memCase(a, t, v) {
  const m = E.memoire;
  if (!m[a]) m[a] = {};
  if (!m[a][t]) m[a][t] = {};
  if (!m[a][t][v]) m[a][t][v] = { n: 0, s: 0, s2: 0, maj: Date.now() };
  if (m[a][t][v].s2 === undefined) m[a][t][v].s2 = 0;   /* une case d'avant la variance */
  return fane(m[a][t][v]);
}
const CONFIANCE_K = 6;
const confiance = (n) => n / (n + CONFIANCE_K);
/* L'ecart type d'une case, ou `null` quand on ne peut pas encore le dire :
   une case relue d'une version anterieure n'a pas de somme des carres, et
   inventer un ecart type serait exactement la faute que ce fichier evite. */
function ecartType(c) {
  if (!c || c.n < 2 || !c.s2) return null;
  const moy = c.s / c.n;
  const va = c.s2 / c.n - moy * moy;
  return va > 0 ? Math.sqrt(va) : 0;
}

/* ==========================================================================
 * UNE CASE NE VAUT QUE PAR RAPPORT AUX AUTRES
 *
 * Releve sur la colonie apres soixante et une heures, sur les vingt candidats
 * du dernier tour : note de base de -7 a 44, et l'ajustement appris de +21 a
 * +28 — POUR TOUS. Vingt jetons differents, le meme +25. Un ajustement qui
 * vaut la meme chose pour tout le monde ne distingue plus rien : il decale
 * l'echelle, et c'est tout. Le seuil d'entree l'a suivi jusqu'a 70, s'est
 * bloque la (voir « le seuil montait et ne pouvait plus redescendre »), et la
 * colonie a passe des heures sans acheter — sur un chiffre qui ne parlait pas
 * des jetons.
 *
 * La raison est simple : chaque case retenait sa moyenne BRUTE. Or le flux
 * entier rend, a l'echeance de reference, une moyenne tres positive — quelques
 * dix-fois au milieu de beaucoup de petites pertes. Toutes les cases heritent
 * donc de ce +25 de fond, et « liq 1-5k rend +38 » ne dit pas que cette case
 * est bonne : elle est a peine au-dessus du lot. La seule chose qu'une case
 * sache dire, c'est en quoi elle differe du reste.
 *
 * On soustrait donc le fond — la moyenne de TOUT ce qu'on a observe, tenue
 * dans `E.base` et fanee comme les cases. Une case qui rend le fond pese zero ;
 * au-dessus elle monte la note, en dessous elle la baisse. Le fond n'est
 * soustrait que quand il est mesure sur assez d'observations : en dessous, on
 * ne soustrait rien, comme avant.
 *
 * Il ne s'applique qu'aux agents qui NOTENT un jeton (voir `analyse`). La
 * Sentinelle et le Promoteur apprennent des DIFFERENCES — ce qu'a rendu une
 * sortie contre ce que garder aurait donne — et un fond de rendement n'a rien
 * a faire dans une difference.
 * ======================================================================== */
const BASE_MIN_OBS = 20;
function apprendBase(r) {
  if (!E.base || typeof E.base !== 'object') E.base = { n: 0, s: 0, s2: 0, maj: Date.now() };
  const c = fane(E.base);
  const x = Math.max(-95, Math.min(300, r));
  c.n++; c.s += x; c.s2 += x * x;
}
function baseCourante() {
  const c = E.base ? fane(E.base) : null;
  if (!c || !(c.n >= BASE_MIN_OBS)) return 0;
  return c.s / c.n;
}

function ajustementAgent(agent, cases, base) {
  if (!cases) return 0;
  const fond = (typeof base === 'number' && isFinite(base)) ? base : 0;
  let somme = 0, vus = 0;
  /* La case non lue la MIEUX OBSERVEE de cet agent, et elle seule. Voir la
     table des cases non lues, plus haut : les trois traits d'un agent sortent
     souvent d'un seul appel, donc trois « inconnu » ne sont qu'un seul fait. */
  let creux = null, creuxN = 0;
  for (const k in cases) {
    const c = memLit(agent, k, cases[k]);
    if (!c || !c.n) continue;
    /* ---- UNE CASE QUI NE PREDIT RIEN NE PESE PAS ----
     * Sa moyenne peut etre flatteuse ; si les resultats sont partout, elle est
     * le fruit du hasard. On la degonfle par sa propre dispersion plutot que
     * de la laisser tirer la note. */
    const sd = ecartType(c);
    const fiable = sd === null ? 1 : Math.max(0.25, Math.min(1, ECART_TYPE_BRUIT / Math.max(1, sd)));
    const part = confiance(c.n) * fiable * Math.max(-30, Math.min(30, c.s / c.n - fond));
    if (caseNonLue(cases[k])) {
      /* Bornee a zero PAR LE HAUT : ne rien savoir peut inquieter, ne peut
         jamais rassurer. C'est la regle du haut du fichier, tenue ici. */
      if (c.n > creuxN) { creuxN = c.n; creux = Math.min(0, part); }
      continue;
    }
    somme += part;
    vus++;
  }
  if (creux !== null) { somme += creux; vus++; }
  if (!vus) return 0;
  return Math.max(-12, Math.min(12, somme * 0.45));
}
function apprendAgent(agent, cases, rendement) {
  if (!cases) return;
  const r = Math.max(-95, Math.min(300, rendement));
  for (const k in cases) { const c = memCase(agent, k, cases[k]); c.n++; c.s += r; c.s2 += r * r; }
}
function leconsDe(agent, max) {
  const m = E.memoire[agent] || {}, out = [];
  for (const t in m) for (const v in m[t]) {
    const c = fane(m[t][v]);
    if (c.n < 2) continue;
    const moy = c.s / c.n;
    const sd = ecartType(c);
    /* `nonLue` est PUBLIE, pas cache. Ces lignes-la restent affichables — « ce
       que valent les jetons qu'on n'a pas pu lire » est une vraie mesure — mais
       lues sans le mot, elles se lisent comme un jugement sur le jeton, alors
       qu'elles jugent nos propres lectures. Le mot est la difference. */
    /* Traduit ICI, a la sortie, jamais dans la cle : voir la table des mots. */
    out.push({ quoi: enMots(v), n: Math.round(c.n * 10) / 10, moyenne: Math.round(moy * 10) / 10,
               ecart: sd === null ? null : Math.round(sd * 10) / 10,
               nonLue: caseNonLue(v) || undefined,
               poids: confiance(c.n) * Math.abs(moy) });
  }
  out.sort((a, b) => b.poids - a.poids);
  return out.slice(0, max || 3);
}

/* ---- LES TRAITS D'UN JETON, PAR AGENT ----
 * Construits depuis le roster, donc valables pour les agents nes hier comme
 * pour ceux du depart. Un agent ne voit que SES traits : c'est ce qui fait
 * qu'ils apprennent tous, chacun sur ce dont il repond. */
function traitsDe(t) {
  const out = {};
  const APART = ['banque', 'execution', 'veille', 'prolonge'];
  for (const a of E.roster) {
    /* ---- CEUX QUI APPRENNENT DE LEUR PROPRE TRAVAIL ----
     * Le Banquier apprend d'une mise, le Closer d'une duree, la Sentinelle de
     * ses alertes, le Promoteur de ses prolongations. Aucun des quatre
     * n'apprend des traits du jeton — et c'est justement la demande : « chaque
     * agent doit apprendre et ameliorer son propre travail, pas attendre le
     * resultat final des trades ». */
    if (APART.indexOf(a.role) >= 0) continue;
    const c = {};
    for (const spec of a.traits) c[nomTrait(spec)] = litTrait(spec, t);
    out[a.key] = c;
  }
  return out;
}
/* Les agents qui apprennent d'une position fermee : tous ceux qui portent des
   traits de jeton. Le Banquier et le Closer apprennent, eux aussi, mais sur
   leurs propres cases — la mise et la duree. */
/* Ceux qui n'apprennent pas d'un rendement. Le Veilleur en fait partie par
   construction : il regarde et ne decide rien, donc il n'y a aucune decision
   dont il puisse tirer une lecon. L'y laisser l'aurait inscrit parmi les
   apprenants — sans effet, ses traits etant vides, mais en le presentant a
   l'ecran comme un agent qui apprend alors qu'il ne le fera jamais. */
const ROLES_A_PART = ['banque', 'execution', 'veille', 'prolonge', 'suivi'];
function apprenants() {
  return E.roster.filter((a) => ROLES_A_PART.indexOf(a.role) < 0).map((a) => a.key);
}

/* ==========================================================================
 * LE BANQUIER
 *
 * « Quand on place le bet il faudrait deux agents, un en plus gestion de
 *   bankroll. Il s'adapte à la bankroll qu'il a actuellement et s'améliore
 *   avec le temps. Il connaît toutes les techniques possibles pour gérer une
 *   bankroll. Chaque agent prend des notes et retient toutes les données pour
 *   s'améliorer seul. »
 *
 * Deux agents decident donc a l'ouverture : le Closer dit OUI, le Banquier dit
 * COMBIEN. Jusqu'ici la mise etait une constante — cinquante dollars, que la
 * caisse en contienne mille ou cent. C'est le defaut qui tue les caisses : la
 * meme mise sur une caisse qui a fondu est une part de plus en plus grande, et
 * la ruine arrive par un chemin que personne ne regarde.
 *
 * ---- LES METHODES QU'IL CONNAIT ----
 *
 * Ce sont les vraies, pas des noms. Il les essaie et il garde le releve de
 * chacune, par REGIME de caisse — parce qu'une methode qui va bien quand on
 * est au-dessus du depart n'est pas forcement celle qui ramene d'un creux.
 *
 *   fixe       la mise de depart, quoi qu'il arrive. Le temoin : sans lui, on
 *              ne saurait pas si les autres font mieux que rien.
 *   part       un pourcentage constant de la caisse. Mise a l'echelle : on ne
 *              peut jamais se ruiner, on peut seulement s'approcher de zero.
 *   kelly      la part optimale au sens de Kelly, calculee sur SON propre taux
 *              de reussite et SON propre rapport gain/perte — et divisee par
 *              quatre. Kelly plein est mathematiquement optimal et
 *              pratiquement insupportable : il suppose qu'on connait ses
 *              probabilites, et on ne les connait jamais.
 *   confiance  proportionnelle a la marge de la note au-dessus du seuil. Une
 *              note de 90 engage plus qu'une note de 56.
 *   paliers    on reduit apres une serie perdante, on remonte apres une serie
 *              gagnante. Ce n'est pas une martingale — c'est l'inverse, et
 *              c'est voulu : doubler apres une perte est la seule methode qui
 *              garantit la ruine.
 *
 * ---- ET CE QU'IL NE PEUT PAS APPRENDRE ----
 *
 * Les quatre bornes en tete de fichier. Il choisit sa methode ; il ne choisit
 * pas de miser un tiers de la caisse sur un jeton de deux minutes.
 * ======================================================================== */
const METHODES = ['fixe', 'part', 'kelly', 'confiance', 'paliers'];
const PART_BASE = 0.03;         /* 3 % de la caisse : le point de depart de « part » */

/* Le regime de la caisse. Le creux est separe du reste a dessein : c'est le
   moment ou les methodes se distinguent vraiment, et ou une mauvaise fait le
   plus de degats. */
function regime() {
  const b = E.banque;
  const creux = b.pic > 0 ? (b.pic - E.tresor) / b.pic : 0;
  if (creux >= 0.15) return 'en creux';
  if (E.tresor < DEPART * 0.9) return 'sous le depart';
  if (E.tresor > DEPART * 1.2) return 'au-dessus';
  return 'autour du depart';
}

/* Ce que la colonie a reellement obtenu : son taux de reussite et le rapport
   entre ce que gagne une gagnante et ce que perd une perdante. Sans ces deux
   chiffres, Kelly n'est qu'une formule ; avec eux, c'est une mesure. */
function statsRendement() {
  const g = E.banque.memoire.__global || null;
  if (!g || g.n < 8) return null;
  const p = g.gagnantes / g.n;
  const moyG = g.gagnantes ? g.sommeGains / g.gagnantes : 0;
  const moyP = (g.n - g.gagnantes) ? g.sommePertes / (g.n - g.gagnantes) : 0;
  if (!(moyP > 0)) return null;
  return { p, b: moyG / moyP, n: g.n };
}

function partDeLaMethode(m, score) {
  const b = E.banque;
  if (m === 'fixe') return E.tresor > 0 ? MISE / E.tresor : PART_BASE;
  if (m === 'part') return PART_BASE;
  if (m === 'confiance') {
    const marge = Math.max(0, Math.min(1, (score - SEUIL) / Math.max(1, 100 - SEUIL)));
    return PART_BASE * (0.6 + 1.4 * marge);
  }
  if (m === 'paliers') {
    /* La serie compte les positions fermees d'affilee dans le meme sens. On
       reduit quand ca va mal, on remonte quand ca va bien — et jamais
       l'inverse, qui est la martingale. */
    const s = b.serie || 0;
    const f = s <= -3 ? 0.4 : s <= -1 ? 0.7 : s >= 3 ? 1.4 : s >= 1 ? 1.15 : 1;
    return PART_BASE * f;
  }
  if (m === 'kelly') {
    const st = statsRendement();
    /* Sans releve, Kelly n'a rien pour calculer. On ne devine pas : on retombe
       sur la part de base, et on le DIT dans la raison. */
    if (!st) return PART_BASE;
    const f = (st.p * st.b - (1 - st.p)) / st.b;
    return Math.max(0, f) / 4;   /* Kelly au quart */
  }
  return PART_BASE;
}

/* La methode retenue : celle dont le releve est le meilleur DANS LE REGIME OU
   L'ON EST, a confiance egale. En dessous de quelques observations, on garde
   celle par defaut plutot que de suivre un coup de chance. */
function methodeApprise() {
  const reg = regime();
  let best = null;
  for (const m of METHODES) {
    const c = E.banque.memoire[m + '|' + reg];
    if (!c || c.n < 5) continue;
    const note = confiance(c.n) * (c.s / c.n);
    if (!best || note > best.note) best = { m, note, moy: c.s / c.n, n: c.n };
  }
  if (!best) return { methode: E.banque.methode || 'part', appris: false, regime: reg };
  return { methode: best.m, appris: true, regime: reg,
           moy: Math.round(best.moy * 10) / 10, n: best.n };
}

/* ---- COMBIEN ENGAGER ----
 * Rend la mise ET la raison, en toutes lettres. Une mise sans sa raison est un
 * chiffre qu'on ne peut pas contester ; celle-ci s'affiche sur la page avec ce
 * qui l'a bornee. */
function miseDe(score) {
  const ch = methodeApprise();
  const engage = E.positions.reduce((s, p) => s + (p.mise || 0), 0);
  const raisons = [];

  if (E.tresor < PLANCHER) return { mise: 0, methode: ch.methode, regime: ch.regime,
    raison: 'treasury below the $' + PLANCHER + ' floor: we stop opening', arret: true };

  let part = partDeLaMethode(ch.methode, score);
  if (ch.methode === 'kelly' && !statsRendement()) raisons.push('Kelly without enough record: base fraction');

  let mise = E.tresor * part;
  const plafondUn = E.tresor * MISE_PART_MAX;
  if (mise > plafondUn) { mise = plafondUn; raisons.push('capped at ' + (MISE_PART_MAX * 100) + '% of the treasury'); }
  const restant = E.tresor * EXPO_PART_MAX - engage;
  if (mise > restant) { mise = restant; raisons.push('total exposure capped at ' + (EXPO_PART_MAX * 100) + '%'); }
  if (mise < MISE_MIN) {
    if (restant < MISE_MIN) return { mise: 0, methode: ch.methode, regime: ch.regime,
      raison: 'already $' + Math.round(engage) + ' committed: no room left under the exposure cap' };
    mise = MISE_MIN; raisons.push('raised to the $' + MISE_MIN + ' minimum');
  }
  if (mise > E.tresor) { mise = E.tresor; raisons.push('capped at the treasury'); }
  mise = Math.round(mise * 100) / 100;
  return { mise, methode: ch.methode, appris: ch.appris, regime: ch.regime,
           part: Math.round(part * 10000) / 100,
           raison: raisons.length ? raisons.join(' · ') : ch.methode + ' method, « ' + enMots(ch.regime) + ' » regime' };
}

/* ---- CE QUE LE BANQUIER RETIENT D'UNE POSITION FERMEE ----
 * Le rendement en POURCENTAGE, pas en dollars : sinon la methode qui mise le
 * plus gagne toujours dans le releve, quel que soit son merite. Et il retient
 * le releve global dont Kelly a besoin. */
function banquierApprend(p, rendement) {
  const b = E.banque;
  const cle = (p.methode || 'fixe') + '|' + (p.regime || 'autour du depart');
  const c = b.memoire[cle] || (b.memoire[cle] = { n: 0, s: 0, s2: 0 });
  const r = Math.max(-95, Math.min(300, rendement));
  c.n++; c.s += r; c.s2 += r * r;

  const g = b.memoire.__global || (b.memoire.__global = { n: 0, gagnantes: 0, sommeGains: 0, sommePertes: 0 });
  g.n++;
  if (r > 0) { g.gagnantes++; g.sommeGains += r; } else g.sommePertes += Math.abs(r);

  b.serie = r > 0 ? Math.max(1, (b.serie || 0) + 1) : Math.min(-1, (b.serie || 0) - 1);
  if (E.tresor > (b.pic || 0)) b.pic = E.tresor;
  b.methode = methodeApprise().methode;
}

/* ==========================================================================
 * NOTER UN JETON QUI VIENT DE NAITRE
 *
 * La note mesure ce qui EXISTE a cet age. Et ce qui n'existe pas ne rapporte
 * rien : un champ qu'on n'a pas lu vaut « inconnu », jamais « bon ».
 * ======================================================================== */
function scoreBase(t) {
  const g = t.g || {}, ch = t.chaine || {}, x = t.tx || {}, tr = t.trades || {}, d = t.dex || {};
  const h1 = x.h1 || {};
  let s = 30;
  s += t.liq >= 1e5 ? 16 : t.liq >= 25e3 ? 13 : t.liq >= 8e3 ? 9 : t.liq >= 3e3 ? 5 : t.liq >= 1e3 ? 1 : -6;

  const top = (ch.vu && ch.top !== null && ch.top !== undefined) ? ch.top : (g.topSu ? g.top : null);
  if (top === null) s -= 4;
  else s += top < 5 ? 14 : top < 15 ? 9 : top < 30 ? 2 : top < 50 ? -10 : -26;

  const det = (ch.vu && ch.porteurs !== null && ch.porteurs !== undefined) ? ch.porteurs
            : (g.detSue ? g.holders : null);
  if (det === null) s -= 3;
  else s += det >= 120 ? 12 : det >= 50 ? 9 : det >= 20 ? 5 : det >= 8 ? 1 : -6;

  if (ch.vu && ch.brule !== null && ch.brule !== undefined)
    s += ch.brule >= 90 ? 8 : ch.brule >= 50 ? 5 : ch.brule >= 10 ? 2 : 0;

  const ach = h1.buys || 0, ven = h1.sells || 0, uniq = h1.buyers || 0;
  if (ach + ven > 0) {
    const r = ach / Math.max(1, ven);
    s += r >= 2 ? 8 : r >= 1.3 ? 5 : r >= 0.9 ? 1 : r >= 0.6 ? -3 : -8;
  } else s -= 4;
  s += uniq >= 60 ? 9 : uniq >= 25 ? 6 : uniq >= 10 ? 3 : uniq >= 3 ? 0 : -5;

  /* ---- CE QUE LES TRADES AJOUTENT, ET QUE RIEN D'AUTRE NE DIT ----
   * Des PERSONNES, pas des transactions. Quarante achats faits par un seul
   * portefeuille ne valent pas quarante achats faits par trente. Les
   * compteurs agreges sont incapables de faire la difference ; ceux-ci la
   * font, et c'est la seule facon de voir un graphique fabrique. */
  if (tr.vu && tr.n >= 4) {
    s += tr.acheteurs >= 20 ? 8 : tr.acheteurs >= 8 ? 5 : tr.acheteurs >= 3 ? 2 : -4;
    s += tr.partDuPlusGros < 25 ? 5 : tr.partDuPlusGros < 50 ? 2 : tr.partDuPlusGros < 80 ? -6 : -14;
  } else if (tr.vu) s -= 2;

  if (g.taxeSue) s += (g.buyTax + g.sellTax) === 0 ? 6 : (g.buyTax + g.sellTax) <= 10 ? 2 : -14;
  if (g.codeSu) s += g.unverified ? -8 : 5;
  if (g.have) {
    if (g.proxy) s -= 6;
    if (g.mintable) s -= 8;
    if (g.slipMod) s -= 8;
    if (g.cooldown) s -= 5;
    if (g.lp >= 50) s += 5;
  }
  /* Une fiche remplie ne rend pas un jeton bon — mais personne ne remplit la
     fiche d'un contrat qu'il compte vider dans l'heure. C'est peu, et c'est
     compte comme peu. */
  if (d.vu) s += d.socials >= 3 ? 4 : d.socials >= 1 ? 2 : 0;

  s += Math.max(-8, Math.min(10, (t.ch_m5 || 0) * 0.25));
  return s;
}

/* ==========================================================================
 * LES VETOS
 *
 * Ils sont dans le CODE, un par garde, et aucun apprentissage ne les desserre.
 * C'est la frontiere annoncee en tete de fichier : les agents choisissent leur
 * ordre, leurs traits, leurs specialistes et leurs mises — ils ne choisissent
 * pas de laisser passer un honeypot.
 * ======================================================================== */
function vetoWarden(t) {
  const g = t.g || {};
  if (!g.have) return null;   /* il n'a rien dit : on ne lui fait pas dire « rien a signaler » */
  if (g.honeypot) return 'honeypot';
  if (g.cannotBuy) return 'cannot buy';
  if (g.ownerBal) return 'the owner can rewrite balances';
  if (g.selfd) return 'self-destruct';
  if (g.perslip) return 'per-wallet tax';
  if (g.hpSame) return 'creator already made a honeypot';
  if (g.pausable) return 'transfers can be paused';
  if (g.taxeSue && g.sellTax > 10) return 'sell tax ' + g.sellTax + '%';
  if (g.taxeSue && g.buyTax > 15) return 'buy tax ' + g.buyTax + '%';
  return null;
}
function vetoWhale(t) {
  const ch = t.chaine || {}, g = t.g || {};
  if (ch.personne) return ch.recepteurs + ' addresses touched the token, none of them holds it';
  const top = (ch.vu && ch.top !== null && ch.top !== undefined) ? ch.top : (g.topSu ? g.top : null);
  if (top !== null && top >= 50) return 'one holder holds ' + top.toFixed(0) + '% of the float';
  return null;
}
/* ---- LE VETO QUE SEULS LES TRADES PERMETTENT ----
 * Un portefeuille qui fait presque tout le volume achete et revend a lui-meme
 * pour fabriquer un graphique et des compteurs. Le flux des pools voit
 * quarante transactions et trouve ca vivant ; les trades voient un seul
 * portefeuille et voient la mise en scene. */
function vetoWhisper(t) {
  const x = t.trades || {};
  if (!x.vu || x.n < 5) return null;   /* trop peu pour conclure : on ne conclut pas */
  if (x.partDuPlusGros >= 85 && x.portefeuilles <= 2)
    return 'a single wallet makes ' + x.partDuPlusGros.toFixed(0) + '% of the volume';
  if (x.acheteurs === 0 && x.achats > 0)
    return 'buys with no identifiable buyer';
  return null;
}
/* ---- « INVESTIS PAS DANS DES RUG PULL DEJA RUG. LA CHART EST A 2K MC, Y'A UN
 *      GROS VOLUME DESSUS, C'EST PAS DU TOUT NORMAL. » ----
 *
 * C'est exact, et le detail compte : un gros volume sur une capitalisation de
 * deux mille dollars n'est pas un marche actif, c'est ce qui reste APRES. Les
 * sorties se bousculent sur ce qui n'a plus de fond, et la note ne le voyait
 * pas — elle comptait meme le volume comme un signe de vie.
 *
 * Trois formes, toutes lisibles dans le flux des pools, donc GRATUITES : elles
 * ecartent le jeton avant qu'un seul appel ne soit paye pour lui.
 */
/* ==========================================================================
 * LES PLANCHERS, ET POURQUOI CEUX-LA
 *
 * Repris d'un robot qui tourne et dont le reglage est publie : capitalisation
 * minimale, piscine minimale, rapport piscine/capitalisation, et surtout des
 * BORNES DE HAUSSE — il refuse ce qui a deja fait +100 % en cinq minutes ou
 * +200 % en une heure. C'est le contraire d'un filtre a rendement : c'est un
 * refus d'acheter le sommet d'une bougie, et c'est exactement ce que l'audit
 * de notre propre colonie reprochait a ses achats (« achete ou retenu » :
 * -38,9 % de moyenne, zero monte, trois effondres).
 *
 * Ses chiffres a lui valent pour Solana et Base. Ici la chaine est plus petite,
 * et on ne recopie pas un plancher sans regarder ce qu'il laisse passer :
 * releve sur soixante pools neufs de la chaine 4663, la piscine mediane vaut
 * 4 132 $. Le plancher de ce robot — 20 000 $ — n'en garderait que sept sur
 * soixante ; a 10 000 $ il en reste douze, soit environ quatre candidats par
 * tour, de quoi continuer a trader. C'est ce chiffre-la qui est pose, et il se
 * regle sans toucher au code.
 *
 * Ce qui est refuse ici continue d'etre SUIVI comme tout le reste : l'ombre
 * est ecrite avant le refus, donc l'audit dira dans la journee si ces
 * planchers ont protege ou coute — ce qu'aucune conviction ne peut dire.
 * ======================================================================== */
function nEnv(nom, defaut) {
  const v = parseFloat(process.env[nom]);
  return isFinite(v) && v >= 0 ? v : defaut;
}
/* ---- ET L'AGE MINIMUM ----
 *
 * « Le pool doit etre age de plusieurs heures pour eviter les rug pull. »
 *
 * C'est le renversement complet de ce que faisait la colonie : elle ne
 * regardait QUE les deux premieres minutes. Un jeton de deux minutes n'a rien
 * prouve — ni que sa piscine tient, ni que le deployeur ne l'a pas videe, ni
 * que quelqu'un d'autre que lui l'a achete. A deux heures, ces trois questions
 * ont une reponse, et elle est lisible.
 *
 * Ce que ca coute est reel et il faut le dire : le flux des nouveaux pools ne
 * porte qu'une dizaine de MINUTES d'historique sur six pages. Un jeton de deux
 * heures n'y est plus. Il ne peut donc arriver que par la case surveillance,
 * qui le redemande a son adresse — c'est elle qui rend cette regle jouable,
 * et sans elle la colonie n'achetait plus rien du tout.
 *
 * Un refus « trop jeune » n'est donc pas un refus comme les autres : il ne
 * dit rien du jeton, il dit l'heure. Il donne droit a une reprise quelle que
 * soit la note, sans quoi on ecarterait a deux minutes ce qu'on voulait juger
 * a deux heures. */
/* ==========================================================================
 * LES DEUX BORNES QUE LA COLONIE A LE DROIT DE BOUGER
 *
 * « Veux-tu que la colonie puisse bouger ces deux bornes elle-meme, avec un
 *   plafond et un journal ? — Oui. »
 *
 * C'est un changement de nature, et il merite qu'on ecrive pourquoi il tient.
 *
 * ---- POURQUOI CELLES-LA, ET AUCUNE AUTRE ----
 *
 * L'age minimum et la profondeur de piscine ne protegent de RIEN en
 * eux-memes. Ils protegent de deux choses mesurables et rien d'autre : un
 * jeton trop jeune n'a pas encore de prix qu'on sache relire, et une piscine
 * trop mince mange le trade en glissement. Ce sont des reglages de METIER.
 *
 * Les controles de securite — honeypot, taxes, pouvoirs du proprietaire,
 * concentration — et les bornes de mise ne bougent pas et ne bougeront pas.
 * Un systeme qui peut apprendre a lever sa propre garde l'apprend toujours, et
 * exactement une fois.
 *
 * ---- POURQUOI CA NE DERIVE PAS VERS ZERO ----
 *
 * Parce que la boucle lit DEUX mesures opposees, pas une.
 *
 * L'audit dit ce que le refus a COUTE : ce que la regle a ecarte est-il monte
 * ? Une boucle qui n'ecouterait que lui desserrerait jusqu'a n'avoir plus de
 * regle du tout — c'est exactement le piege annonce.
 *
 * Le compteur d'abandons dit ce que le desserrage a COUTE : combien de
 * positions n'ont jamais pu etre relues jusqu'a l'echeance. C'est la mesure
 * directe du « trop jeune, trop petit », et c'est elle qui reserre. Les deux
 * tirent en sens inverse, et les butees tiennent le tout.
 *
 * ---- ET LE RESERRAGE EST AUSSI AUTOMATIQUE QUE LE DESSERRAGE ----
 *
 * Sans ca, ce ne serait pas un reglage, ce serait une descente.
 * ======================================================================== */
const BORNES = {
  /* min et max sont ECRITS ICI. L'apprentissage se deplace dedans, jamais au
     dela — et `pas` est petit expres : on veut une pente, pas un saut. */
  ageMin:     { env: 'AGE_ACHAT_MIN', defaut: 15, min: 4, max: 90, pas: 2 },
  liqParMise: { env: 'LIQ_PAR_MISE',  defaut: 25, min: 8, max: 60, pas: 3 },
  /* ---- LE PLAFOND DE CAPITALISATION ----
   * Releve du 8 septembre : la meilleure case mesuree etait « 30 min a 2 h
   * × cap 0,5-5 M$ », +65 % sur 25 ombres — et le plafond d'achat etait a
   * 100 000 $, ecrit en dur. Il bouge donc comme les deux autres, sur
   * l'audit de sa propre regle (« cap above the buy ceiling »). `sens: -1` :
   * resserrer, ici, c'est BAISSER le plafond. Et les abandons ne le
   * gouvernent pas : une position perdue de vue est une position trop
   * jeune ou trop mince, jamais une trop grosse.
   *
   * ---- 25 000 $ AU DEPART, ET LA BUTEE BASSE AVEC ----
   * Releve du 12 septembre, 114 fermetures papier et 116 reelles relues avec
   * leur capitalisation d'achat. Ce qu'on achetait entre 25 et 50k — la
   * moitie des achats, 61 sur 114 — est la pire tranche : 39 % de gagnants
   * pour -2,6 % en papier, 29 % pour -7,3 % en reel. Entre 10 et 25k : 64 %
   * de gagnants pour +2,3 % en papier (33), 40 % pour -5,2 % en reel (43).
   * Sous 10k : 71 % pour +21,8 % (14 papier), +9,4 % (10 reels). La butee
   * basse etait a 50 000 $ : la borne y dormait, et l'audit de ce qu'elle
   * refusait (27 % de montes sur 998, contre 35 % pour ce qu'on achete) ne
   * pouvait ni la descendre ni rien dire des 25-50k qu'elle laissait passer.
   * Le plafond part donc de 25 000 $, et ce qu'il refuse entre 25 et 50k
   * tombe sous l'audit de sa propre regle : si ces jetons montent plus que
   * ce qu'on achete, la regle coute et le plafond remonte tout seul.
   *
   * ---- 30 000 $ LE 13 SEPTEMBRE, A LA DEMANDE DU PROPRIETAIRE ----
   * « Elargir de 2k mc a 30k la zone de recherche d'achat. » Les tranches
   * mesurees (10-25k contre 25-50k) ne disent rien de 25-30k en particulier ;
   * c'est sa decision, datee. Et le pas passe de 25 000 a 10 000 $ : un
   * plafond qui bouge par bonds de 25 000 ne peut visiter que 25k, 50k, 75k,
   * et jamais 30 ou 40 — l'apprentissage se fait a pas fins ou pas du tout. */
  /* ---- BUTEE HAUTE A 500 000 $ LE 17 SEPTEMBRE ----
   * La vanne de famine a monte le plafond de 30 000 a 630 000 $ en quatre
   * jours, de 10 000 en 10 000, parce que ce qu'il refusait montait plus que
   * ce qu'on achetait (58 % sur les 72 derniers juges). Le carnet, lui, par
   * capitalisation d'achat : 100-500k, 25 trades, +1,9 % ; au-dela de 500k,
   * UN trade, HPAY a 570k, -63,6 % en douze minutes, coupe par le Veilleur.
   * Un seul trade ne juge rien ; c'est le proprietaire qui pose la limite,
   * et elle est datee. Une valeur apprise au-dessus est ramenee a la butee
   * (voir `recadreLesBornes`), pas remise au defaut : elle a ete apprise en
   * montant, seule la limite bouge. */
  mcMax:      { env: 'MC_ACHAT_MAX', defaut: 30000, min: 30000, max: 500000, pas: 10000, sens: -1, sansAbandons: true },
  /* ---- LE PLAFOND DE POMPE, MESURE PENDANT DES JOURS SANS POUVOIR BOUGER ----
   *
   * Releve du 11 septembre, 5 925 tours. Ce que la colonie ACHETE monte dans
   * 35 % des cas, pour +22,7 % de moyenne. Et « already up too far: we would be
   * paying the top » — la regle qui refuse d'entrer apres une pompe — a ecarte
   * 1 056 jetons qui montent dans 35 % des cas, pour +31,9 % de moyenne.
   *
   * Meme taux de reussite, et une moyenne MEILLEURE, sur mille observations.
   * Cette regle ne protege de rien : elle ecarte exactement la meme chose que
   * ce qu'on achete, en mieux. C'est, de loin, le plus gros cout mesure du
   * systeme — et le seul des grands refus dont la colonie n'avait AUCUN moyen
   * d'agir, parce qu'il n'etait pas dans cette table.
   *
   * Il y entre donc, avec les memes garde-fous que les autres : des butees
   * ecrites dans le code qu'aucune mesure ne franchit, un pas petit, un repos
   * de vingt-quatre tours entre deux mouvements, et le taux d'abandon qui
   * gouverne — un jeton achete apres une pompe qu'on ne sait plus relire est
   * exactement le genre de position qu'on perd de vue, donc cette regle-la
   * n'est PAS `sansAbandons`.
   *
   * `sens: -1` : resserrer, ici, c'est BAISSER le plafond. L'heure d'apres
   * reste toujours accrochee au double (300 / 600 aujourd'hui) : c'est un
   * rapport qui n'a jamais ete mis en cause, et un seul bouton se juge.
   *
   * ---- 6 octobre 2026 : le plafond atteint sa butee, et il coute ENCORE ----
   * La colonie a monte `pumpMax` jusqu'a 300 (la butee d'alors), toute seule, et
   * il est reste coince la. Releve en direct ce jour (20 453 tours) : la regle
   * « already up too far » ecarte n=3 441 jetons (670 sur 7 jours) qui montent
   * dans 41 % des cas (48 % sur 7 j), +39,4 % de moyenne (+34,5 %), et dont la
   * sortie capterait 6,6 % (10,6 % sur 7 j). La reference « achete ou retenu »,
   * elle : n=299, montent 26 % (20 % sur 7 j), +18,8 %, sortie 4,1 % (2,1 %).
   * Ses refus battent ce qu'on achete sur la frequence, la moyenne ET la sortie,
   * sur gros echantillon. Seul bemol mesure : ils s'effondrent plus souvent
   * (33 % contre 21 %) — plus de variance, mais la sortie les met quand meme
   * devant. Le plafond du proprietaire monte donc de 300 a 500 (1 h = 1 000),
   * pour rendre a la boucle la marge que la mesure a gagnee ; elle y montera par
   * pas de 25, un cran toutes les 24 tours, gouvernee par le taux d'abandon. Un
   * jeton deja +500 % en cinq minutes reste refuse : c'est le garde-fou garde. */
  pumpMax:    { env: 'PUMP_MAX_M5', defaut: 100, min: 50, max: 500, pas: 25, sens: -1 },
};
/* La valeur en vigueur : ce que la colonie a appris, ou l'environnement tant
   qu'elle n'a rien appris. Toujours ramenee entre les butees — un etat relu
   d'une version plus permissive ne peut pas les contourner. */
function borne(k) {
  const b = BORNES[k];
  const appris = (E.bornes || {})[k];
  const v = (typeof appris === 'number' && isFinite(appris)) ? appris : nEnv(b.env, b.defaut);
  return Math.min(b.max, Math.max(b.min, v));
}
/* Le desserrage se paie en positions qu'on ne sait plus suivre : c'est la
   SEULE contrepartie mesuree, et c'est elle qui rend la boucle honnete. */
/* ---- ELLE SE MESURE SUR CE QUI VIENT DE SE PASSER, PAS SUR TOUTE LA VIE ----
 *
 * Releve sur la colonie apres soixante et une heures : 13 positions perdues de
 * vue sur 87 ouvertes, soit 14,9 % — entre le « sain » (8 %) et le « trop »
 * (20 %). La borne d'age n'a donc pas bouge une seule fois en trois jours,
 * alors que l'audit de sa regle disait la meme chose a chaque tour : « trop
 * jeune », 79 suivis, 44 % de montes, +58 % de moyenne. La regle la plus
 * chere de la colonie etait jugee coupable par l'audit et couverte par une
 * part d'abandons qui ne pouvait plus changer.
 *
 * Parce que cette part etait cumulee DEPUIS LE DEBUT. Dix des treize abandons
 * datent d'avant le Veilleur et le prix de secours — le trou qu'ils ont bouche.
 * Depuis, presque plus rien ne se perd, et la part s'en apercoit a la vitesse
 * de 1/87 par position : il faudrait des semaines pour redescendre sous 8 %
 * sans un seul nouvel abandon. Une mesure qui decrit un passe repare n'est pas
 * une mesure du present.
 *
 * On garde donc les quarante dernieres positions reglees — suivie jusqu'au
 * bout, ou perdue de vue — et c'est sur elles qu'on juge, des qu'il y en a
 * douze. En dessous, le cumul d'avant fait foi, comme avant : un etat relu
 * d'hier n'a pas encore de fenetre, et ne doit pas se retrouver sans mesure. */
const SUIVIS_FENETRE = 40;
function noteSuivi(perdue) {
  if (!Array.isArray(E.suivis)) E.suivis = [];
  E.suivis.push(perdue ? 1 : 0);
  if (E.suivis.length > SUIVIS_FENETRE) E.suivis = E.suivis.slice(-SUIVIS_FENETRE);
}
function partAbandons() {
  const s = Array.isArray(E.suivis) ? E.suivis : [];
  if (s.length >= 12) return s.reduce((a, b) => a + b, 0) / s.length;
  const ouv = E.ouvertures || 0;
  if (ouv < 12) return null;                    /* trop peu pour conclure */
  return ((E.compteurs.abandonneeSansPrix || 0) + (E.compteurs.prixAberrant || 0)) / ouv;
}
const ABANDON_TROP = nEnv('ABANDON_TROP_PART', 0.20);   /* au-dessus, on reserre */
const ABANDON_SAIN = nEnv('ABANDON_SAIN_PART', 0.08);   /* en dessous, on peut desserrer */
const AUDIT_MIN_OBS = 12;        /* en dessous, une part de montees est du bruit */
const AUDIT_COUTE = 40;          /* % de montees au-dessus duquel la regle coute */
const AUDIT_PROTEGE = 15;        /* et en dessous duquel elle protege vraiment */
const BORNES_REPOS = 24;         /* tours entre deux mouvements : on regarde l'effet */

/* La ligne d'audit d'une regle, par son libelle de famille. Quand plusieurs
   libelles correspondent — le meme refus a ete formule en francais puis en
   anglais, et les deux familles coexistent — on prend CELLE QUI A LE PLUS
   D'OBSERVATIONS : `find` rendait la premiere par ordre de montees, c'est-a-dire
   parfois une ligne a quarante observations au lieu d'une a mille. */
function auditDe(motif) {
  const l = auditPourDecider().filter((x) => motif.test(x.cle));
  if (!l.length) return null;
  return l.reduce((a, b) => ((b.n || 0) > (a.n || 0) ? b : a));
}

/* ==========================================================================
 * UNE REGLE SE JUGE CONTRE CE QU'ON ACHETE, PAS CONTRE UN CHIFFRE ROND
 *
 * `AUDIT_COUTE` valait 40 % et `AUDIT_PROTEGE` 15 %, ecrits en dur. Or la
 * question n'est pas « ce refus ecarte-t-il des jetons qui montent ? » — tous
 * en ecartent — mais « en ecarte-t-il PLUS QUE CE QU'ON ACHETE ? ».
 *
 * Releve du 11 septembre : ce qu'on achete monte dans 35 % des cas. Une regle
 * qui ecarte des jetons montant a 35 % ecarte donc exactement la meme chose que
 * ce qu'on prend — elle ne protege de rien — et pourtant, jugee contre 40, elle
 * etait declaree « ni l'un ni l'autre » et ne bougeait jamais. C'est le cas de
 * « already up too far », mille cinquante-six observations.
 *
 * La page faisait deja cette correction pour l'affichage, et le commentaire y
 * est ecrit depuis des jours : « la ligne de reference etait jugee comme une
 * regle, et chaque regle etait jugee contre un chiffre fixe alors que ce qu'on
 * ACHETE monte a 36 % ». L'ecran avait ete corrige ; la DECISION, non. Elle
 * l'est ici.
 *
 * Les deux constantes restent, comme repli : tant que la reference n'a pas
 * assez d'observations pour valoir quelque chose, on ne va pas juger sur elle.
 * ======================================================================== */
const REF_PROTEGE = 0.45;        /* sous 45 % de la reference, la regle protege vraiment */
function refMontes(fenetre) {
  const tout = auditComplet();
  const brut = tout.find((x) => x.cle === 'achete ou retenu');
  /* La reference de la fenetre demandee — voir `auditPourDecider`. */
  const r = (fenetre === '7 days' && brut && brut.n7 >= AUDIT7_MIN)
    ? Object.assign({}, brut, { n: brut.n7, montes: brut.montes7, partMontes: brut.partMontes7, fenetre: '7 days' })
    : brut;
  return (r && r.n >= AUDIT_MIN_OBS && typeof r.partMontes === 'number') ? r : null;
}
/** Les deux seuils du jour : relatifs a ce qu'on achete, ou les anciens fixes. */
function seuilsAudit(fenetre) {
  const r = refMontes(fenetre);
  if (!r) return { coute: AUDIT_COUTE, protege: AUDIT_PROTEGE, ref: null };
  return { coute: r.partMontes,
           protege: Math.round(r.partMontes * REF_PROTEGE),
           ref: r };
}

/* ==========================================================================
 * UNE BORNE QUI NE CHANGE AUCUN PLANCHER NE BOUGE PAS POUR RIEN
 *
 * Rapport du 27 septembre 2026. `liqParMise` a bouge 69 fois en 76 heures (sur
 * 77 creneaux possibles), entre 8 et 44, et le plancher de piscine est reste a
 * 13 000 $ dans TOUS les releves : il vaut max(LIQ_ACHAT_MIN 13 000,
 * MISE_REF_USD 40 × liqParMise), et 40 × 60 (la butee) ne fait que 2 400. La
 * famine la desserrait apres 40 tours sans achat ; l'audit la resserrait des
 * qu'un achat revenait (sa ligne monte a 3 %). Le sens dependait donc de la
 * presence d'un achat, pas de la mesure — et chaque mouvement prenait le seul
 * creneau horaire et s'ecrivait au journal (« 38× → 35× → 32× ») pour un geste
 * nul. Le journal disait meme « the highest share of any rule » : 3 %, la part
 * la plus BASSE de l'audit ; elle etait choisie parce qu'elle etait la seule
 * encore desserrable.
 *
 * Donc :
 *   — la famine ne propose plus une borne dont le desserrage ne change aucun
 *     plancher (tant que 40 × 60 < 13 000, c'est liqParMise, toujours) ;
 *   — un mouvement de l'audit qui ne change aucun plancher est fait, mais
 *     COMPTE seulement (`borneSansEffet_<cle>`) : ni journal, ni creneau. Une
 *     borne inerte ne bouge qu'une fois par `BORNES_REPOS` tours, sur son propre
 *     repos. liqParMise monte ainsi a 60 et s'y arrete (~15 h) : si le plancher
 *     fixe de 13 000 $ etait un jour abaisse, le plancher cache serait 2 400 $,
 *     pas les 320 $ ou l'oscillation l'avait laissee le 25/09 ;
 *   — aucune butee ne bouge, aucun seuil non plus. */
function changeUnPlancher(k, valeur) {
  if (!E.bornes) E.bornes = {};
  const avait = Object.prototype.hasOwnProperty.call(E.bornes, k), garde = E.bornes[k];
  const avant = JSON.stringify(planchers());
  E.bornes[k] = valeur;
  const apres = JSON.stringify(planchers());
  if (avait) E.bornes[k] = garde; else delete E.bornes[k];
  return avant !== apres;
}
function revoitLesBornes() {
  if (!nEnv('BORNES_APPRISES', 1)) return false;
  if (!E.bornes) E.bornes = {};
  E.depuisBornes = (E.depuisBornes || 0) + 1;
  if (E.depuisBornes < BORNES_REPOS) return false;

  const ab = partAbandons();
  /* Les seuils du jour, rapportes a ce qu'on achete — voir `seuilsAudit`. */
  const S = seuilsAudit();
  /* ==========================================================================
   * UNE REGLE QUI NE LAISSE PLUS RIEN PASSER N'EST PLUS UNE REGLE
   *
   * Releve du 12 septembre, et c'est une regression que ce fichier s'est faite
   * a lui-meme. Les trois bornes apprises etaient TOUTES a leur butee la plus
   * serree — age minimum 90 min (le maximum du code), profondeur exigee 60 fois
   * la mise (le maximum), plafond de capitalisation 50 000 $ (le minimum) — et
   * le plancher de piscine avait double dans la journee, de 5 229 $ a 13 079 $.
   * Resultat : zero position ouverte, rien achete depuis vingt-huit tours.
   *
   * Le mecanisme est une roue a cliquet. Une regle qui ecarte des jetons qui
   * montent peu est declaree protectrice, donc on la RESSERRE ; elle en ecarte
   * alors davantage, dont encore moins montent, donc on la resserre encore. Le
   * desserrage, lui, exige que la regle ecarte des jetons qui montent AUTANT
   * que ce qu'on achete — ce qui devient impossible quand on n'achete plus
   * rien, faute de reference. La boucle ne pouvait que se fermer.
   *
   * `revoitStrategie` avait deja sa soupape : au bout de quarante tours sans
   * achat, le seuil d'entree descend d'un cran. Les bornes n'en avaient pas.
   * Elles en ont une maintenant, et elle est symetrique : tant que la colonie
   * est a l'arret, on ne resserre RIEN, et on desserre la borne dont la regle
   * ecarte le plus — celle qui bloque reellement, pas celle qui se juge le
   * mieux. Les butees du code restent, comme partout : une soupape ne les
   * franchit pas.
   * ======================================================================== */
  const faim = (E.toursSansAchat || 0) >= SANS_ACHAT_DESSERRE && !E.positions.length;
  const candidatsFaim = [];
  const cas = [
    { k: 'ageMin', motif: /too young/,
      /* Pas la ligne la plus grosse (le premier regard, a 3 min) : celle de
         la tranche juste sous la borne — ce qu'elle refuse a sa marge. */
      ligne: () => auditPourDecider().find((x) => x.cle === 'scout · ' + bandeSousLaBorne(borne('ageMin'))) || null,
      quoi: 'minimum buy age', unite: ' min' },
    { k: 'liqParMise', motif: /pool below the buy floor|nothing to sell into/,
      quoi: 'pool depth required per stake', unite: '× the stake' },
    { k: 'mcMax', motif: /above the buy ceiling/,
      quoi: 'buy ceiling on market cap', unite: ' $' },
    { k: 'pumpMax', motif: /paying the top|paierait le sommet/,
      quoi: 'how far up we still buy', unite: ' % in five minutes' },
  ];
  for (const c of cas) {
    const b = BORNES[c.k], avant = borne(c.k);
    const l = c.ligne ? c.ligne() : auditDe(c.motif);
    /* La reference de la MEME fenetre que la ligne (7 jours ou cumul). */
    const S = seuilsAudit(l ? l.fenetre : undefined);
    let apres = avant, pourquoi = null;
    /* Le sens d'une borne : resserrer monte l'age et la profondeur, mais
       BAISSE un plafond. Les deux branches ci-dessous parlent en
       « serrer » et « desserrer », et c'est `sens` qui traduit en +/-. */
    const sens = b.sens || 1;
    const serre = () => Math.min(b.max, Math.max(b.min, avant + sens * b.pas));
    const desserre = () => Math.min(b.max, Math.max(b.min, avant - sens * b.pas));
    const peutSerrer = sens > 0 ? avant < b.max : avant > b.min;
    const peutDesserrer = sens > 0 ? avant > b.min : avant < b.max;

    /* ---- ON RESERRE D'ABORD ----
     * Le cout du desserrage se lit sur TOUTES les positions, pas seulement
     * sur celles de cette regle : on le regarde donc avant tout le reste, et
     * il l'emporte. */
    if (faim) {
      /* A l'arret : on ne resserre rien, et on desserre la plus bloquante.
         Le choix se fait plus bas, une fois toutes les lignes connues. */
    } else if (!b.sansAbandons && ab !== null && ab > ABANDON_TROP && peutSerrer) {
      apres = serre();
      pourquoi = Math.round(ab * 100) + '% of opened positions could never be re-read to their '
        + 'deadline. That is what buying too young and too thin costs, and it is measured on '
        + 'every position, not just the ones this rule touches';
    } else if (l && l.n >= AUDIT_MIN_OBS && l.partMontes <= S.protege && peutSerrer) {
      apres = serre();
      pourquoi = 'only ' + l.partMontes + '% of the ' + l.n + ' tokens it set aside went up'
        + (S.ref ? ', against ' + S.ref.partMontes + '% for what we actually buy' : '')
        + ': this rule protects, and it can afford to protect more';
    /* ---- ET ON NE DESSERRE QUE SI LES DEUX SONT D'ACCORD ----
     * L'audit doit dire que la regle coute, ET les abandons doivent etre bas.
     * Un seul des deux ne suffit pas : c'est ce « et » qui empeche la
     * descente. */
    } else if (l && l.n >= AUDIT_MIN_OBS && l.partMontes >= S.coute
               && (b.sansAbandons || (ab !== null && ab < ABANDON_SAIN)) && peutDesserrer) {
      apres = desserre();
      pourquoi = l.partMontes + '% of the ' + l.n + ' tokens it set aside went up (average '
        + l.moyenne + '%)'
        + (S.ref ? ', as often as the ' + S.ref.partMontes + '% we actually buy — it is setting '
                 + 'aside the same thing we take' : '')
        + ', and only ' + Math.round(ab * 100) + '% of opened positions were lost '
        + 'for want of a price: it costs more than it protects';
    }
    if (faim) { candidatsFaim.push({ c, b, avant, l, peutDesserrer, desserre }); continue; }
    if (apres === avant || !pourquoi) continue;
    if (!changeUnPlancher(c.k, apres)) {
      /* Inerte : compte, pas journalise, et le creneau reste aux autres. */
      if (!E.bornesInertes || typeof E.bornesInertes !== 'object') E.bornesInertes = {};
      const dernier = E.bornesInertes[c.k];
      if (typeof dernier === 'number' && (E.tours || 0) - dernier < BORNES_REPOS) continue;
      E.bornes[c.k] = apres;
      E.bornesInertes[c.k] = E.tours || 0;
      compte('borneSansEffet');
      compte('borneSansEffet_' + c.k);
      continue;
    }
    E.bornes[c.k] = apres;
    E.depuisBornes = 0;
    journal('bornes', c.quoi + ' ' + avant + c.unite + ' → ' + apres + c.unite + '. ' + pourquoi
      + '. Bounded to [' + b.min + ', ' + b.max + '] in the code, which no measurement moves.',
      [{ regle: l ? l.cle : c.k, montes: l ? l.partMontes + '%' : null, n: l ? l.n : null,
         fenetre: l ? l.fenetre : null,
         abandons: ab === null ? null : Math.round(ab * 100) + '%' }]);
    return true;
  }
  /* ---- LA SOUPAPE, QUAND PLUS RIEN N'ENTRE ----
   * On desserre CELLE QUI BLOQUE LE PLUS, mesuree au nombre de jetons qu'elle
   * ecarte — pas celle dont l'audit est le plus flatteur. Une seule par
   * passage, comme partout ici : on bouge, puis on REGARDE ce que ca fait. */
  if (faim && candidatsFaim.length) {
    /* Seules celles dont le desserrage change un plancher : desserrer une
       borne inerte n'ouvre rien, et c'etait l'annonce horaire d'un geste nul. */
    const butees = candidatsFaim.filter((x) => x.peutDesserrer);
    const eligibles = butees.filter((x) => changeUnPlancher(x.c.k, x.desserre()));
    if (butees.length > eligibles.length) compte('faimBorneSansEffet');
    if (eligibles.length) {
      /* ---- CELLE DONT LES REFUS MONTENT LE PLUS, PAS CELLE QUI REFUSE LE PLUS ----
       * Nuit du 12 au 13 septembre, six heures : la soupape a desserre trois
       * fois « pool below the buy floor », la regle qui ecarte le plus (5 071
       * jetons) — et dont 2 % seulement montent, contre 35 % pour ce qu'on
       * achete. L'audit l'a resserree a chaque fois vingt-quatre tours plus
       * tard : trois allers-retours, rien de gagne, deux achats en six heures.
       * Pendant ce temps « already up too far » ecartait 1 374 jetons qui
       * montent a 34 %, autant que ce qu'on achete. Desserrer coute ce que
       * les jetons relaches ne font pas : la regle la moins chere a ouvrir
       * est celle dont les refus montent le plus. Sans audit (moins de
       * AUDIT_MIN_OBS), on retombe sur celle qui ecarte le plus. */
      const cout = (x) => (x.l && (x.l.n || 0) >= AUDIT_MIN_OBS && typeof x.l.partMontes === 'number')
        ? x.l.partMontes : -1;
      eligibles.sort((x, y) => (cout(y) - cout(x)) || (((y.l && y.l.n) || 0) - ((x.l && x.l.n) || 0)));
      const g = eligibles[0];
      const S = seuilsAudit(g.l ? g.l.fenetre : undefined);
      const apres = g.desserre();
      if (apres !== g.avant) {
        E.bornes[g.c.k] = apres;
        E.depuisBornes = 0;
        compte('borneDesserreeFaim');
        journal('bornes', g.c.quoi + ' ' + g.avant + g.c.unite + ' → ' + apres + g.c.unite
          + '. Nothing has been bought for ' + (E.toursSansAchat || 0) + ' turns and no position is open: '
          + 'a rule that lets nothing through can no longer be judged on what it sets aside. '
          + (cout(g) >= 0
              ? 'Of what it sets aside, ' + g.l.partMontes + '% went up (' + g.l.n + ' tokens'
                + (S.ref ? ', against ' + S.ref.partMontes + '% for what we buy' : '')
                + (eligibles.length === 1
                    ? '): the only bound that can still be loosened. '
                    : '): the highest share among the ' + eligibles.length
                      + ' bounds that can still be loosened, so loosening it costs the least. ')
              : (eligibles.length === 1
                  ? 'It is the only bound that can still be loosened (' + ((g.l && g.l.n) || 0) + ' tokens set aside). '
                  : 'This is the one that sets aside the most (' + ((g.l && g.l.n) || 0) + ' tokens), so it is the one that gives. '))
          + 'Bounded to [' + g.b.min + ', ' + g.b.max + '] in the code, which no measurement moves.',
          [{ regle: g.l ? g.l.cle : g.c.k, n: g.l ? g.l.n : null,
             toursSansAchat: E.toursSansAchat || 0 }]);
        return true;
      }
    }
  }
  return false;
}

function planchers() {
  return {
    /* ---- LE PLANCHER BAISSE, ET C'EST LA MESURE QUI LE DIT ----
     *
     * Il arretait 58 % de tous les refus — plus de la moitie a lui seul,
     * contre 7 % pour le suivant. Et jusqu'ici on ne pouvait pas savoir s'il
     * protegeait : l'audit rangeait chaque refus sous une cle qui contenait
     * la taille de SA piscine, donc chaque jeton faisait une case a un seul
     * element, et le panneau ecarte tout ce qui a moins de trois. La seule
     * regle qu'il fallait juger etait la seule invisible.
     *
     * Regroupe par regle, le releve est tombe :
     *
     *   « piscine sous le plancher »   n=9   +26,5 % de moyenne   0 effondre
     *   « piscine pour une capi... »   n=16  +82,4 % de moyenne   1 effondre
     *
     * Zero effondre sur neuf. Ce plancher n'ecarte pas des pieges, il ecarte
     * des gains. A comparer avec la borne de hausse, qui elle merite sa
     * place — « deja +x % en cinq minutes » : n=40, 14 montes mais 20
     * EFFONDRES. Celle-la protege vraiment, et on n'y touche pas.
     *
     * D'ou 5 000 et 8 000. Ce ne sont pas des chiffres ronds choisis au
     * hasard : le flux des nouveaux pools de cette chaine sert des piscines
     * de 4 000 a 6 000 $, et un plancher a 10 000 les eliminait toutes avant
     * meme de les juger. La colonie lisait, jugeait bien, et refusait tout.
     *
     * Ces bornes restent reglables par l'environnement, et elles restent
     * ECRITES ICI : un agent ne peut pas les baisser lui-meme. Un systeme qui
     * peut apprendre a baisser sa propre garde l'apprend toujours, une fois
     * exactement. C'est un humain qui bouge ce chiffre, sur une mesure. */
    /* ---- ET IL BAISSE ENCORE, PARCE QUE LA MESURE LE REDIT ----
     *
     * « Il ne trade quasiment jamais depuis hier. »
     *
     * Sur le dernier tour du serveur, les VINGT candidats ont ete arretes par
     * le Scout — pas un seul n'a atteint l'Oracle. Et les piscines qu'il
     * refusait etaient celles-ci :
     *
     *   519 · 1 586 · 3 332 · 3 977 · 4 053 · 4 112 · 4 265 · 4 384 · 4 710
     *
     * C'est le marche entier de cette chaine. Un plancher a 5 000 ne trie pas
     * dedans : il l'efface. Et l'audit, deuxieme fois de suite, dit la meme
     * chose que la premiere — « piscine sous le plancher » : 11 suivis, 4
     * montes de +20 % ou plus, ZERO effondre, +21,6 % de moyenne. Un refus
     * qui n'a jamais evite un seul effondrement n'est pas une protection.
     *
     * ---- ALORS POURQUOI GARDER UN PLANCHER ----
     *
     * Parce qu'il y a une vraie raison, et ce n'est pas « petit = dangereux ».
     * C'est le GLISSEMENT : entrer 42 $ dans une piscine de 519 $, c'est
     * bouger le prix de 8 % en achetant, et le rebouger en sortant. La perte
     * est mecanique, elle n'a rien a voir avec le jeton.
     *
     * Le plancher suit donc la MISE au lieu d'etre un chiffre choisi a la
     * main : vingt-cinq fois la plus grosse mise que le Banquier puisse poser.
     * A 1 366 $ de caisse et 8 % au maximum par jeton, ca fait 109 $ de mise
     * et 2 731 $ de plancher — ce qui laisse passer tout ce qui est au-dessus
     * de 3 000 et ecarte les 519 et les 1 586, exactement les deux ou le
     * glissement mange le trade. Et quand la caisse grandit, le plancher monte
     * tout seul : une regle qui se regle elle-meme sur la seule chose qui
     * change vraiment.
     *
     * Le plancher fixe reste, en dessous, comme garde-fou pour une caisse
     * minuscule ; les deux sont reglables par l'environnement. Un agent ne
     * peut toujours pas les bouger : c'est un humain, sur une mesure. */
    /* ---- ET DESORMAIS LA COLONIE PEUT BOUGER CE CRAN-LA ELLE-MEME ----
     * `borne()` rend ce que `revoitLesBornes` a appris, ou la valeur de
     * l'environnement tant qu'elle n'a rien appris. Les butees, elles, sont
     * ecrites en dur juste au-dessus de cette fonction : aucun apprentissage
     * ne les franchit. */
    /* ---- LA MISE QUE LE PLANCHER PROTEGE EST CELLE DU MIROIR, PAS CELLE DU PAPIER ----
     *
     * 13 septembre. « Quand la caisse grandit, le plancher monte tout seul »
     * — et la caisse du PAPIER a fait +175 % depuis le 1er, sans qu'un dollar
     * reel ait bouge : 2 754 $ de tresor fictif, 220 $ de mise fictive, 60
     * fois ca, 13 025 $ de plancher. Les ordres reels du miroir font 15 a
     * 26 $ (0,006 a 0,010 ETH sur 234 fermetures). Le glissement que ce
     * plancher protege se calcule sur CES ordres-la : un plancher qui suit
     * une caisse de papier ne protege de rien, il ferme le marche a mesure
     * que le papier s'invente des gains — 96 tours sans achat ce matin.
     *
     * Le plancher suit donc une mise de reference en dollars, `MISE_REF_USD`,
     * multipliee par la profondeur apprise. Le proprietaire a tranche le 13
     * septembre : « le ramener a ce que la mise reelle justifie ». La mise
     * reelle, sur les 60 dernieres fermetures : 15 $ de mediane, 25 $ de
     * moyenne, 39 $ au plus (0,0157 ETH). La reference est ce plus gros
     * ordre, 40 $ : a 60 fois, 2 400 $ ; a 25 fois, 1 000 $, et le plancher
     * fixe de 1 200 $ tient dessous. Ce que les ombres disent des piscines, a
     * trente minutes, sur 18 227 observations : moins de 1k -6,5 %, 1-5k
     * -1,3 % (6 815), 5-25k +1,8 % (8 433), 25-100k +24,4 % (2 618). La
     * tranche 1-5k perd un peu en moyenne ; ce qui protege vraiment d'une
     * piscine trop mince, c'est l'aller-retour devise avant chaque achat
     * (`ALLER_RETOUR_MAX`), qui mesure le glissement reel de CET ordre sur
     * CETTE piscine. Le carnet, decoupe par piscine d'achat, dira le reste. */
    /* ---- 13 000 $ FIXES, LE 16 SEPTEMBRE, PARCE QUE LE CARNET L'A DIT ----
     * Le 13, le plancher est descendu a 2 400 $ (40 $ de mise reelle, fois
     * 60). Trois jours et 139 trades papier plus tard, decoupes par piscine
     * d'achat : 6-13k, 28 trades, -7,8 % de moyenne, 29 % de gagnants ;
     * 13-25k, 106 trades, +1,2 %, 46 % ; 25-100k, 31 trades, +2,3 %, 42 %.
     * Et les ombres, sur 27 922 observations a trente minutes : piscine 1-5k
     * -2,7 %, 5-25k -0,4 %, 25-100k +24,8 %. Le glissement d'un ordre de 40 $
     * n'est pas ce qui perd dans une piscine de 8 000 $ : c'est le jeton
     * lui-meme. Le plancher fixe remonte donc a 13 000 $, la ou les trades
     * ont ete positifs ; la mise de reference reste en dessous pour le jour
     * ou ce chiffre redescendra, et le carnet par piscine garde la question
     * ouverte. */
    liq: Math.max(nEnv('LIQ_ACHAT_MIN', 13000),
                  Math.max(0, nEnv('MISE_REF_USD', 40)) * borne('liqParMise')),
    /* ---- ET LA CAPITALISATION CESSE DE FAIRE LE TRAVAIL DE LA PISCINE ----
     *
     * « SWOGE AI est toujours bloque. »
     *
     * Le releve du serveur, apres la baisse a 4 000, sur un tour reel. Les
     * capitalisations refusees :
     *
     *     3 789 · 3 274 · 3 285 · 3 939 · 3 301 · 3 964
     *
     * Le plancher etait a 4 000. Il coupait a TRENTE-SIX DOLLARS pres. Sur
     * une chaine dont les capitalisations se serrent entre 3 200 et 4 000,
     * ce n'est plus un filtre : c'est un tirage au sort qui elimine la moitie
     * du flux selon de quel cote d'un chiffre rond le jeton est tombe. Et
     * l'audit, troisieme fois de suite, dit la meme chose : ZERO effondre.
     *
     * ---- CE QU'UN PLANCHER DE CAPITALISATION PROTEGE VRAIMENT ----
     *
     * Il avait ete pose pour une raison precise, et elle est ecrite plus
     * haut : les positions restees ouvertes treize heures sans un prix relu
     * avaient toutes une capitalisation d'achat entre 5 759 et 15 738 $. Ce
     * n'etait donc pas un probleme de QUALITE mais de LECTURE — on ne savait
     * pas les recoter. Depuis, le Veilleur relit les positions ouvertes et le
     * prix de secours existe : ce trou-la est bouche ailleurs, par ce qui le
     * bouchait vraiment.
     *
     * Ce qui reste dangereux, c'est d'entrer dans quelque chose de trop mince
     * pour en ressortir — et ca, c'est la PISCINE qui le mesure, pas la
     * capitalisation. Le plancher de piscine suit deja la mise. Garder en
     * plus une borne de capitalisation posee a la main, c'est faire deux fois
     * le meme travail, et le faire moins bien la seconde fois.
     *
     * Il reste donc, mais comme garde-fou d'absurdite, pas comme jugement :
     * on n'achete pas un jeton qui vaut moins que dix fois notre mise — la, ce
     * qu'on achete EST le marche, et le revendre n'a pas de sens. A 1 366 $ de
     * caisse ca fait 1 093 $, et le plancher fixe de 1 500 $ tient au-dessus.
     * Les six refuses ci-dessus passent tous ; un jeton a 200 $ de
     * capitalisation, non. */
    /* ---- 2 000 $, ET PLUS UN PLANCHER QUI MONTE AVEC LA CAISSE ----
     * 13 septembre, le proprietaire : « elargir de 2k mc a 30k la zone de
     * recherche d'achat ». Le terme « dix fois la mise » suivait la caisse du
     * PAPIER (2 754 $ → un plancher a 2 171 $), qui n'est pas de l'argent : la
     * mise du miroir est de l'ordre de 45 $, dix fois ca fait 450 $, bien
     * sous 2 000. Le plancher est donc le reglage, et rien d'autre ; la
     * profondeur de piscine, elle, suit toujours la mise (`liqParMise`). */
    /* ---- 25 000 $ LE 16 SEPTEMBRE : LE CARNET L'A DIT ----
     * Le 13, le proprietaire demandait « de 2k a 30k ». Trois jours et 172
     * trades plus tard, par capitalisation d'achat : sous 25k, 47 trades,
     * -6,4 %, 30 % de gagnants, -236 $ ; 25k et plus, 125 trades, +1,6 %,
     * 48 %. Les ombres, sur 27 922 jetons : mc 10-25k -6,6 %, <10k -6,1 %,
     * 50-100k +35 %. Sur cette chaine, les petites capitalisations
     * s'effondrent. Le plancher est reglable, et la ligne d'audit « cap
     * below the buy floor » dira si ce qu'il refuse se met a monter. */
    mc: Math.max(0, nEnv('MC_ACHAT_MIN', 25000)),
    mcMax: borne('mcMax'),
    /* ---- QUINZE MINUTES, ET POURQUOI PAS DEUX HEURES ----
     *
     * Deux heures etaient posees pour eviter les rug pulls. La colonie a
     * mesure le contraire pendant trente-deux heures, sur ses propres ombres :
     * les jetons ecartes pour « trop jeune » ont rendu +65 % et +124 % de
     * moyenne a l'echeance, cinq et trois montes, ZERO effondre sur neuf.
     *
     * Et la regle avait casse la protection qu'elle devait renforcer. A deux
     * heures, lire les transferts d'un jeton demande ~71 000 blocs : seul le
     * noeud officiel les sert, il sature, et le Cobaye n'a donc jamais pu
     * simuler la sortie — 33 « non testable » sur 34. L'epreuve qui detecte
     * vraiment un honeypot ne tournait plus.
     *
     * Quinze minutes plutot que vingt, et ce n'est pas un arrondi : a 0,101 s
     * par bloc, quinze minutes font 8 900 blocs. C'est SOUS les dix mille du
     * noeud de secours, qui redevient donc capable de compter les porteurs
     * quand l'officiel sature. A vingt minutes il en faudrait 11 900, et le
     * secours redeviendrait inutile.
     *
     * Ce que ce chiffre ne pretend pas : qu'un jeton de quinze minutes ne
     * ruggera pas. Il ruggera parfois. Mais la colonie vend en cinq a vingt
     * minutes, avec des paliers a +15/+40/+80 % — elle n'est pas la a la
     * troisieme heure — et c'est le Cobaye, redevenu operationnel, qui porte
     * la protection contre le piege. */
    ageMin: borne('ageMin'),
    /* Appris, dans les butees du code — voir `BORNES.pumpMax`. L'heure reste
       accrochee au double des cinq minutes, sauf reglage explicite. */
    pumpM5: borne('pumpMax'),
    pumpH1: nEnv('PUMP_MAX_H1', borne('pumpMax') * 2),
    dumpM5: nEnv('DUMP_MAX_M5', 40),
    dumpH1: nEnv('DUMP_MAX_H1', 50),
  };
}

/* ==========================================================================
 * LA COLONIE NE TRADE QUE LES PAIRES CONTRE L'ETH
 *
 * « Fais en sorte que la colonie ne trade que des paires Robinhood ETH,
 *   que ça soit réaliste. »
 *
 * Mesure le 4 septembre : sur les vingt derniers achats de la colonie, onze
 * etaient cotes en GLD, SPY, AMC, TTWO, SGOV, cbBTC — des actions et de l'or
 * tokenises, pas de l'ETH. Le papier les achetait sans frais ; le miroir,
 * lui, ne peut pas les suivre sans un double saut. Un papier qui gagne sur
 * des paires qu'aucun ordre reel ne peut prendre n'est pas un releve, c'est
 * une fiction. La colonie refuse donc, au Scout, tout jeton dont la paire
 * n'est pas cotee en ETH — et le dit avec la monnaie.
 *
 * La monnaie vient de la source qui a donne le jeton : GeckoTerminal nomme le
 * `quote_token` de chaque pool (l'ETH natif y porte l'adresse 0xeeee…),
 * DexScreener son `quoteToken`. Sans information, on ne refuse pas : on ne
 * condamne pas sur ce qu'on n'a pas lu.
 * ======================================================================== */
const WETH_RH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73';
const ADRESSES_ETH = [WETH_RH, '0x0000000000000000000000000000000000000000',
                      '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'];
function pairesEthSeules() { return String(process.env.PAIRES_ETH_SEULES || '1') !== '0'; }
/** true : cotee en ETH ; false : cotee en autre chose ; null : on ne sait pas. */
function coteEnEth(q) {
  if (!q) return null;
  const adr = String(q.adr || '').toLowerCase();
  if (adr && ADRESSES_ETH.indexOf(adr) >= 0) return true;
  const sym = String(q.sym || '').toUpperCase();
  if (!adr && !sym) return null;
  return /^W?ETH$/.test(sym);
}

/* ---- LES PONTS DU MIROIR ----
 * « Il n'y a plus de trades, les filtres sont trop stricts. » 8 septembre, un
 * tour : 39 examines, 18 cotes en NVDA, USDG ou GOOGL, 0 en ETH. Le miroir
 * sait desormais franchir un PONT (ETH <-> NVDA, ETH <-> USDG : voir
 * MIROIR_PONTS dans miroir.js) : une paire cotee dans une monnaie qu'il sait
 * franchir est suivable par un ordre reel, donc achetable par le papier. C'est
 * le miroir qui le dit — il mesure le pont, sa liquidite, son age — et il
 * repond en synchrone sur ce qu'il a deja mesure : un pont inconnu vaut non
 * ce tour-ci, et la mesure part ; au tour suivant, la reponse est la. Sans
 * miroir pose, rien ne change : cote en autre chose que l'ETH, refuse. */
function franchissable(q) {
  if (!q || !q.adr || !miroir || typeof miroir.pontConnu !== 'function') return false;
  try { return miroir.pontConnu(q.adr, q.sym) === true; } catch (e) { return false; }
}
const lanceurSerieMin = () => (process.env.LANCEUR_SERIE_MIN !== undefined && process.env.LANCEUR_SERIE_MIN !== ''
  && Number.isFinite(Number(process.env.LANCEUR_SERIE_MIN))) ? Number(process.env.LANCEUR_SERIE_MIN) : 2;
function vetoScout(t) {
  /* ---- L'OBSERVATION, AVANT TOUT LE RESTE ----
   * Un jeton admis pour juger le plafond d'age est refuse ICI, en premier, et
   * pour cette raison-la. C'est ce qui garantit qu'il n'est jamais achete — et
   * qu'il ne coute aucune place, un refus du Scout etant gratuit. */
  if (t.observation)
    return 'too old (' + Math.round(t.minutes || 0) + ' min): watched only, never bought';
  /* La regle la plus precise passe d'abord : « cotee en GLD » dit ce qui se
     passe, un plancher ne dirait que « trop petit ». */
  if (pairesEthSeules() && coteEnEth(t.quote) === false && !franchissable(t.quote))
    return 'quoted in ' + (String((t.quote && t.quote.sym) || '?').toUpperCase().slice(0, 12))
         + ', not ETH: a real order could not follow it';
  const v = t.vol || {}, mc = t.mc || 0, liq = t.liq || 0;
  const P = planchers();
  /* ---- LE REPOS APRES UNE VENTE ---- voir `noteVendu`. */
  const cv = E.connus[t.addr];
  if (cv && cv.vendu && REACHAT_REPOS_MIN > 0) {
    const depuis = (Date.now() - cv.vendu) / 60000;
    if (depuis >= 0 && depuis < REACHAT_REPOS_MIN)
      return 'sold ' + Math.round(depuis) + ' min ago: cooling down for '
           + Math.round(REACHAT_REPOS_MIN) + ' min before buying it again';
  }
  /* ---- LE LANCEUR EN SERIE ----
   * Demande du proprietaire, 27/09/2026 : « supprimer les sources de launcher
   * si c'est negatif ». Mesure du jour (lecons du Scout, chaque jeton suivi a
   * son echeance) : lanceur a 4+ lancements, 911 obs, -44,3 % en moyenne ;
   * 2-3 lancements, 474 obs, -32,7 % — contre +0,5 % pour l'ensemble des
   * jetons suivis (48 557). Carnet : 0 des 288 trades fermes depuis le 12/09
   * ne venait d'un launchpad, le score les ecartait deja. Ce refus ne change
   * donc AUCUN achat mesure ; il les arrete avant GoPlus, la chaine et
   * CoinGecko (dont le budget du mois est depasse). Refus du Scout = ombre
   * gardee : la ligne d'audit « serial launcher » dira s'il protege.
   * LANCEUR_SERIE_MIN=0 le coupe. */
  if (lanceurSerieMin() > 0 && t.pad && t.pad.lances >= lanceurSerieMin())
    return 'serial launcher: ' + t.pad.lances + ' launches from the same wallet';
  /* ---- LA CHUTE ---- */
  if (P.dumpH1 > 0 && t.ch_h1 <= -P.dumpH1)
    return 'already down ' + Math.round(-t.ch_h1) + '% in an hour';
  if (P.dumpM5 > 0 && t.ch_m5 <= -P.dumpM5)
    return 'already down ' + Math.round(-t.ch_m5) + '% in five minutes';
  if (t.ch_h6 <= -80) return 'already down ' + Math.round(-t.ch_h6) + '% in six hours';
  /* ---- ET LA HAUSSE, QUI COUTE AUTANT ----
   * Entrer apres un +300 % de cinq minutes, c'est payer le sommet a quelqu'un
   * qui sort. Le chiffre ne dit rien du jeton ; il dit ou l'on entre. */
  if (P.pumpM5 > 0 && t.ch_m5 >= P.pumpM5)
    return 'already +' + Math.round(t.ch_m5) + '% in five minutes: we would be paying the top';
  if (P.pumpH1 > 0 && t.ch_h1 >= P.pumpH1)
    return 'already +' + Math.round(t.ch_h1) + '% in an hour: we would be paying the top';
  /* ---- LES REGLES QUI DISENT QUELQUE CHOSE DE PRECIS PASSENT D'ABORD ----
   * Un plancher explique seulement « trop petit ». « Ce n'est plus un marche,
   * c'est une sortie » explique CE QUI SE PASSE, et c'est cette phrase-la
   * qu'on veut lire dans l'audit et a l'ecran. Les deux ecartent le meme
   * jeton ; seule la premiere apprend quelque chose a qui la lit. */
  /* Le cas signale : deux mille de capitalisation, un gros volume dessus. */
  if (mc > 0 && mc < 20000 && v.h1 > mc * 2)
    return '$' + Math.round(v.h1) + ' of volume on a $' + Math.round(mc)
         + ' cap: that is not a market any more, that is an exit';
  /* Et une piscine qui ne represente presque plus rien de la capitalisation :
     il n'y a plus de quoi sortir, quel que soit le prix affiche. */
  if (mc > 50000 && liq > 0 && liq < mc * 0.01)
    return '$' + Math.round(liq) + ' pool for a $' + Math.round(mc)
         + ' cap: nothing to sell into';
  /* ---- ET ENFIN CE QU'ON NE POURRA NI SUIVRE NI VENDRE ----
   * Les positions restees ouvertes treize heures sans un seul prix relu
   * avaient toutes une capitalisation d'achat entre 5 759 $ et 15 738 $ ; les
   * deux que l'on savait coter valaient 60 877 $ et 234 892 $. */
  if (P.liq > 0 && liq > 0 && liq < P.liq)
    return '$' + Math.round(liq) + ' pool: below the buy floor ($'
         + Math.round(P.liq) + ')';
  if (P.mc > 0 && mc > 0 && mc < P.mc)
    return '$' + Math.round(mc) + ' cap: below the buy floor ($'
         + Math.round(P.mc) + ')';
  if (P.mcMax > 0 && mc > P.mcMax)
    return '$' + Math.round(mc) + ' cap: above the buy ceiling ($'
         + Math.round(P.mcMax) + '), most of the multiple is already done';
  /* ---- L'AGE, EN DERNIER ----
   * Parce que c'est le seul refus qui se PERIME : les autres portent sur ce
   * qu'est le jeton, celui-la sur l'heure qu'il est. Le mettre en dernier
   * garantit qu'un jeton ecarte pour son age l'aurait ete de toute facon si
   * quelque chose d'autre clochait — et donc que la reprise ne ramene pas un
   * jeton deja condamne. */
  /* ---- LE QUOTA DES JEUNES ----
   * Avant de reporter pour l age : si la tranche de ce jeton est celle que
   * l audit designe — sous la borne, bien echantillonnee, strategie positive,
   * et montant au moins autant que ce qu on achete — on en laisse passer un
   * petit nombre par tour. L age est le DERNIER veto, donc ce jeton a deja
   * franchi tout le reste : le quota n ouvre rien d autre. */
  if (P.ageMin > 0 && t.minutes !== null && t.minutes !== undefined && t.minutes < P.ageMin
      && quotaJeunePrend(t)) return null;
  if (P.ageMin > 0 && t.minutes !== null && t.minutes !== undefined && t.minutes < P.ageMin)
    /* ---- ON DIT L'ATTENTE DANS L'UNITE OU ELLE EST ----
     * La phrase divisait toujours par 60 : a quinze minutes elle affichait
     * « on attend 0.3 h ». Reste de l'epoque ou l'attente etait de deux
     * heures. Ca a fait croire — a son auteur comme a son lecteur — que la
     * colonie mettait des jetons de cote pour des heures, alors qu'elle les
     * reprend au quart d'heure.
     * Et le mot compte : ce n'est pas un refus, c'est un REPORT. Le jeton
     * revient quand il a l'age (voir la reprise par l'age, plus bas). Le dire
     * ici evite de lire l'alerte comme une perte de flux. */
    return 'too young (' + Math.round(t.minutes) + ' min): picked up again at '
         + (P.ageMin < 60 ? Math.round(P.ageMin) + ' min'
                          : Math.round(P.ageMin / 60 * 10) / 10 + ' h')
         + ', once we know whether the pool holds';
  return null;
}

/* ==========================================================================
 * LA PRESENCE DU PROJET
 *
 * « Il faudrait acheter que des cryptos avec site web, Telegram et Twitter, et
 *   DexScreener a jour. »
 *
 * C'est une regle severe, et elle l'est plus qu'elle n'en a l'air : releve sur
 * huit jetons pris dans le flux des PROFILS de DexScreener — donc parmi les
 * plus susceptibles d'avoir une presence — AUCUN ne portait les trois. La
 * plupart n'ont que Twitter, les sites sont rares, Telegram encore plus.
 *
 * Elle est donc appliquee telle que demandee, mais reglable sans toucher au
 * code (SOCIAUX_EXIGES), et surtout MESUREE : les jetons refuses ici sont
 * suivis comme les autres, et l'audit dira dans la journee ce que cette regle
 * a coute ou epargne. C'est la seule facon de trancher une question pareille.
 *
 * ---- ET « PAS ENCORE VU » N'EST PAS « ABSENT » ----
 *
 * DexScreener ne connait qu'un jeton sur douze a deux minutes : il n'a pas
 * encore indexe. Refuser ces jetons pour « aucun reseau » serait leur reprocher
 * notre propre calendrier. On les ecarte pour ce qui est vrai — « pas encore
 * verifiable » — et ils repassent en surveillance, donc ils reviendront quand
 * DexScreener les connaitra.
 * ======================================================================== */
/* ---- TROIS RESEAUX EXIGES, C'ETAIT TROP ----
 *
 * « Verifie si c'est important d'avoir Telegram, site et Twitter — peut-etre
 *   qu'on est trop severe la-dessus et qu'on loupe des opportunites. »
 *
 * Mesure, une fois l'audit regroupe par regle : « il manque : site, telegram »
 * — n=13, +28,6 % de moyenne, 6 montes, 2 effondres. On ecartait des jetons
 * qui, en majorite, montaient.
 *
 * Un jeton de quinze minutes n'a souvent qu'un compte X : le site arrive plus
 * tard, le Telegram aussi. Exiger les trois AU MOMENT DE L'ACHAT ne mesure pas
 * le serieux du projet, ca mesure son age — et l'age, une autre regle s'en
 * occupe deja.
 *
 * On garde UNE exigence : une presence publique, n'importe laquelle. Un jeton
 * qui n'a ni site, ni X, ni Telegram n'a personne derriere — la, l'absence dit
 * quelque chose. La liste reste reglable par SOCIAUX_EXIGES, et vide desactive
 * la regle. */
/* ==========================================================================
 * CE QUE 172 TRADES ONT DIT, LE 16 SEPTEMBRE
 *
 * Le carnet, ligne a ligne, du 12 au 16 : -102 $ en tout. Les 23 coupes de la
 * Sentinelle (a -35 % et pire, tirees par le Veilleur) font -763 $ ; les 149
 * autres trades font +660 $, +5,8 % de moyenne, 50 % de gagnants. Tout ce que
 * le papier perd, il le perd sur des jetons qui s'effondrent dans les
 * minutes qui suivent l'achat. Ce qui les distingue AVANT l'achat :
 *
 *   reseaux publics   3 et plus : 65 trades, +4,0 %, 57 % de gagnants, 3 coupes
 *                     1 ou 2    : 107 trades, -3,4 %, 35 %, 20 coupes
 *   volatilite        plus de 12 % par bougie : 21 trades, -7,9 %, 6 coupes
 *   capitalisation    sous 25k : 47 trades, -6,4 % ; 25k et plus : 125, +1,6 %
 *
 * Les trois ensemble : 45 trades, +5,7 %, 58 % de gagnants, 2 coupes — et
 * positif chacun des cinq jours, la ou l'ensemble ne l'etait que deux jours
 * sur cinq. Les ombres disent la meme chose sur 27 922 jetons : 3+ reseaux
 * +10,7 %, aucun -6,7 % ; mc 10-25k -6,6 %, 50-100k +35 %.
 *
 * Trois portes, donc, chacune reglable, chacune avec sa ligne d'audit : si ce
 * qu'elle refuse monte plus que ce qu'on achete, ca se verra. Un echantillon
 * de 172 est ce qu'il est ; c'est l'audit qui confirmera ou infirmera. */
const sociauxMin = () => Math.max(0, Math.round(nEnv('SOCIAUX_MIN', 3)));
const volaMax = () => Math.max(0, nEnv('VOLA_MAX', 12));
const SOCIAUX_DEFAUT = 'un';
function sociauxExiges() {
  const v = (process.env.SOCIAUX_EXIGES === undefined ? SOCIAUX_DEFAUT : process.env.SOCIAUX_EXIGES);
  return String(v).split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
}
/* ---- STAGE 2 : LA FENETRE PRE-INDEX (12/12/2026) ----
 * `CAPTURE_PREINDEX` (off | observe | reel). Un jeton GRADUE et deja prix par
 * GeckoTerminal, mais pas encore indexe par DexScreener, peut passer la porte
 * Oracle « not indexed » et etre juge par TOUTES les autres portes (baleine,
 * warden, plancher, cobaye, relecture, rentree). Mesure du 12/12 en ombre :
 * « not indexed by DexScreener yet (known) » rend strat +25,8 sur n=8 226
 * (8 % d'effondres) contre +2,6 pour « achete ou retenu » (n=348, 21 %).
 *   off     : rien ne change (defaut).
 *   observe : le candidat qui passe tout n'est PAS achete — marque en ombre,
 *             pour mesurer en termes de tour reel ce que la fenetre aurait rendu.
 *   reel    : achete par la voie normale (miroir sous MIROIR_EXECUTE + gardes).
 * On ne peut PAS verifier les reseaux sans DexScreener : on s'en remet aux autres
 * portes (dont le warden/honeypot), exactement comme un achat ordinaire. */
function capturePreIndex() {
  const v = String((process.env.CAPTURE_PREINDEX == null ? '' : process.env.CAPTURE_PREINDEX)).trim().toLowerCase();
  return (v === 'observe' || v === 'reel') ? v : 'off';
}
/* Gradue = a franchi le seuil WETH d'un launchpad vers Uniswap (filtre a argent
   reel, ~1,2 % des lancements). pons et hood.fun graduent ; secretpad est un
   lancement direct (pas une graduation sur courbe), donc exclu. */
function estGradue(t) { return !!(t.pons || (t.pad && t.pad.hood)); }
function vetoOracle(t) {
  const exiges = sociauxExiges();
  if (!exiges.length) return null;                 /* la regle est desactivee */
  const d = t.dex;
  if (!d || !d.vu) {
    /* On distingue « on n'a pas regarde » de « il n'y est pas » : le premier
       est une absence de notre part, et elle se corrige en revenant plus tard. */
    const sautee = t.saute && t.saute.dex;
    /* Pre-index (Stage 2) : un gradue, prix par GeckoTerminal, pas encore sur
       DexScreener, passe la porte ; les autres gardes decident. */
    if (sautee && capturePreIndex() !== 'off' && estGradue(t) && t.pool && t.prix > 0) {
      t.preIndex = true;
      return null;
    }
    return sautee ? 'not indexed by DexScreener yet (' + Math.round(t.minutes || 0) + ' min)'
                  : 'absent from DexScreener';
  }
  const a = new Set();
  for (const l of (d.liens || [])) {
    const ty = String(l.type || '').toLowerCase();
    a.add(ty === 'website' ? 'site' : ty);
  }
  /* `un` : n'importe quelle presence publique suffit. C'est le reglage par
     defaut, et il se lit comme ce qu'il est — pas une liste de trois noms
     dont on aurait retire deux au hasard. */
  if (exiges.length === 1 && exiges[0] === 'un') {
    if (a.size === 0) return 'no public presence at all: no site, no X, no Telegram';
  } else {
    const manque = exiges.filter((x) => !a.has(x));
    if (manque.length) return 'missing: ' + manque.join(', ');
  }
  /* L'essai des jeunes (voir `essaieJeune`) : un lien public suffit au lieu de trois. */
  const min = t.essaiJeune ? Math.min(sociauxMin(), JEUNES_LIENS_MIN) : sociauxMin();
  if (min > 0 && a.size < min)
    return 'only ' + a.size + ' public link' + (a.size > 1 ? 's' : '') + ': fewer than the ' + min
         + ' measured to pay (3+ links: 65 trades at +4.0%, 1-2 links: 107 at -3.4%)';
  /* La volatilite se lit apres les traits (elle demande les bougies) : sans
     lecture, pas de verdict. */
  const vmax = volaMax();
  if (vmax > 0 && typeof t.vola === 'number' && isFinite(t.vola) && t.vola > vmax)
    return 'too volatile: ' + Math.round(t.vola * 10) / 10 + '% per candle (' + vmax
         + '% at most: above it, 21 trades lost 7.9% on average, six of them cut)';
  return null;
}
const VETOS = { scout: vetoScout, warden: vetoWarden, whale: vetoWhale, whisper: vetoWhisper,
                oracle: vetoOracle };
/* Le Cobaye n'est pas dans cette table : son epreuve demande un appel reseau,
   donc elle ne peut pas etre evaluee dans la boucle synchrone des vetos. Elle
   est jouee dans le tour, juste avant l'ouverture. */

/* Ce dont un agent a besoin pour parler : l'union des besoins de ses traits et
   celui de son veto. C'est ce nombre qui donne son COUT, et le cout est la
   moitie de la decision d'ordre. */
/* L'Oracle lit les bougies avant de parler : sa porte de volatilite en a besoin. */
const BESOIN_VETO = { warden: ['goplus'], whale: ['chaine'], whisper: ['trades'], oracle: ['ohlcv'] };
function besoinsDe(agent) {
  const out = [];
  const pousse = (b) => { if (b && out.indexOf(b) < 0) out.push(b); };
  for (const spec of agent.traits || []) for (const b of besoinsDuTrait(spec)) pousse(b);
  for (const b of (BESOIN_VETO[agent.key] || [])) pousse(b);
  return out;
}
function coutDe(agent, dejaLu) {
  let c = 0;
  for (const b of besoinsDe(agent)) if (!dejaLu || !dejaLu[b]) c += (SERVICES[b] ? SERVICES[b].cout : 1);
  return c;
}

/* Les gardes dans l'ordre courant : ceux qui peuvent refuser, puis l'Oracle,
   qui juge sur ce que les autres ont fait lire. */
function gardesEnOrdre() {
  /* Le Scout d'abord, toujours : son controle ne coute aucun appel, il ne peut
     donc jamais etre rentable de le mettre ailleurs qu'en tete. Ensuite les
     gardes dans l'ordre qu'ils se sont donne, puis l'Oracle qui juge sur ce que
     les autres ont fait lire. */
  const s = E.roster.filter((a) => a.role === 'source');
  const g = E.roster.filter((a) => a.role === 'garde').slice()
    .sort((a, b) => (a.ordre || 0) - (b.ordre || 0));
  const o = E.roster.filter((a) => a.role === 'note');
  /* L'epreuve de vente vient en DERNIER, toujours : elle coute des appels et ne
     sert que sur un jeton qu'on s'apprete a acheter. « Avant le gros achat »,
     donc apres tous les autres controles — la mettre plus tot reviendrait a la
     payer pour des jetons que le Whale allait refuser de toute facon. */
  const e = E.roster.filter((a) => a.role === 'epreuve');
  return s.concat(g, o, e);
}

/* ---- L'ANALYSE COMPLETE ----
 * Elle suppose les donnees deja lues. Le tour, lui, ne lit que ce dont le
 * garde suivant a besoin — mais quand tout est la, le verdict doit etre le
 * meme, et c'est ce que l'essai verifie. */
function analyse(t) {
  const tr = traitsDe(t);
  let sec = null, conc = null;
  for (const a of gardesEnOrdre()) {
    const v = VETOS[a.key];
    if (!v) continue;
    const r = v(t);
    if (!r) continue;
    if (a.key === 'warden') sec = r; else conc = r;
    break;
  }
  /* L'Oracle est le dernier de la file : son veto n'est evalue ci-dessus que
     si personne n'a parle avant, ce qui est bien l'ordre voulu. */
  const base = scoreBase(t);
  const parts = {};
  let adj = 0;
  /* Le fond est soustrait ICI, pour les agents qui notent : voir la note
     au-dessus de `apprendBase`. */
  const fond = baseCourante();
  for (const k of apprenants()) {
    parts[k] = Math.round(ajustementAgent(k, tr[k], fond) * 10) / 10;
    adj += parts[k];
  }
  adj = Math.max(-30, Math.min(30, adj));
  /* L'avis du Conseiller passe par la meme porte etroite que le reste : borne
     ici, jamais la-bas, et incapable de lever un veto — `sec` et `conc` sont
     evalues avant lui et ne le regardent pas. */
  const avis = (t.conseil && isFinite(t.conseil.points))
    ? Math.max(-CONSEIL_POIDS, Math.min(CONSEIL_POIDS, t.conseil.points)) : 0;
  const score = Math.max(0, Math.min(100, Math.round(base + adj + avis)));
  return { sec, conc, traits: tr, parts, base: Math.round(base), adj: Math.round(adj),
           avis: avis, conseil: t.conseil || null, score,
           /* Sans prix relu, on ne sait pas a quoi on achete : on n'achete pas. */
           achete: !sec && !conc && score >= seuilCourant() && t.prix > 0 };
}

/* ==========================================================================
 * LA COLONIE CHANGE SA PROPRE STRUCTURE
 *
 * Trois gestes, et chacun se justifie par un chiffre qu'elle a releve
 * elle-meme. Tout ce qu'elle fait ici est ecrit dans `journalStructure`, avec
 * la mesure qui l'a decide — sinon « les agents s'auto-developpent » n'est
 * qu'une phrase, et personne ne peut verifier qu'il s'est passe quelque chose.
 * ======================================================================== */
/* ---- CE QUE LA COLONIE FAIT, ET CE QU'ELLE EN DIT ----
 *
 * DEMANDE : « verifie qu'elle se reorganise reellement et met des choses
 * concretes en place ».
 *
 * En ouvrant le journal du serveur, la reponse etait a la fois oui et non.
 * Oui : un specialiste etait ne (scout-agemc, le 2 septembre a 3 h 57) et
 * l'ordre des gardes avait ete revu. Non : on ne pouvait pas le VOIR. Les
 * huit lignes publiees etaient huit `regard` du Conseiller, sur six heures,
 * disant huit fois la meme chose :
 *
 *     « Taux de gain de 29,9 % (20/67) avec volatilite extreme… »
 *     « Taux de victoire de 29,9 % (20/67) sur positions fermees… »
 *     « Taux de win de 29,9 % (20/67) avec volatilite extreme… »
 *
 * Un modele repose la meme phrase toutes les cinquante minutes, et elle
 * chassait les actes. Le journal disait donc l'exact contraire de la verite :
 * une colonie qui commente et n'agit pas, alors qu'elle avait agi.
 *
 * Deux regles ici, et aucune ne touche a ce que la colonie FAIT :
 *
 *   1. Un `regard` qui repete le precedent ne prend pas une ligne de plus. On
 *      compare la phrase debarrassee de ses chiffres — c'est ce qui change
 *      d'une fois sur l'autre, pas le propos. La ligne existante est datee a
 *      nouveau et porte un compte. Elle reste donc VRAIE et devient plus
 *      informative : « vu 8 fois » dit quelque chose qu'une seule occurrence
 *      ne disait pas.
 *
 *   2. Les ACTES ne sont jamais chasses par les observations. La vue publie
 *      les huit dernieres lignes comme avant, mais complete avec les derniers
 *      actes s'ils n'y sont pas. Un agent qui nait est un fait de structure ;
 *      une phrase d'un modele est un avis. */
const JOURNAL_ACTES = ['ordre', 'naissance', 'retrait', 'strategie', 'remise'];
/* ---- UNE VOIX NE PREND PAS TOUT LE JOURNAL ----
 *
 * La deduplication ci-dessus attrape une phrase reposee telle quelle. Elle
 * n'attrape PAS ce que le serveur faisait vraiment : le modele reformule a
 * chaque fois — « taux de gain », « taux de victoire », « taux de win »,
 * « taux de reussite » — pour dire exactement la meme chose. Recoupees, les
 * huit lignes reelles ne se ressemblent pas assez pour etre fusionnees sans
 * inventer un seuil de ressemblance, et un seuil regle sur huit exemples est
 * un seuil regle sur rien.
 *
 * On ne mesure donc pas la ressemblance : on borne la PLACE. Le Conseiller a
 * droit a `regardMax` lignes, quoi qu'il dise ; le reste va aux actes de la
 * colonie. C'est vrai sans rien deviner, et ca tient meme le jour ou le
 * modele trouvera huit facons vraiment differentes de dire la meme chose.
 *
 * Les lignes gardees restent les plus RECENTES de chaque sorte : on ne choisit
 * pas quoi montrer, seulement combien. */
function journalPublie(n, regardMax) {
  const j = E.journalStructure || [];
  /* ---- LA BORNE NE S'APPLIQUE QUE S'IL Y A DES ACTES A PROTEGER ----
   * Premier essai : on bornait toujours, puis on completait avec les
   * observations mises de cote pour ne pas rendre un journal a moitie vide.
   * Ce complement DEFAISAIT la borne — huit observations et deux actes
   * rendaient six observations, la borne disant trois. L'essai l'a dit tout
   * de suite, et c'est bien ce qu'on lui demandait.
   *
   * La borne existe pour empecher une voix d'ECRASER les actes. Sans acte,
   * elle n'a rien a proteger : une colonie qui vient de demarrer n'a que les
   * observations du Conseiller, et les rogner ne montrerait rien de plus,
   * seulement moins. On borne donc quand il y a un acte, et pas avant —
   * quitte a publier moins de `n` lignes, ce qui est le bon resultat : cinq
   * lignes qui disent cinq choses valent mieux que huit qui en disent deux. */
  const actes = j.filter((e) => JOURNAL_ACTES.indexOf(e.quoi) >= 0).length;
  const max = actes === 0 ? Infinity : (regardMax === undefined ? 3 : regardMax);
  const out = [];
  let regards = 0;
  for (const e of j) {
    if (out.length >= n) break;
    if (e.quoi === 'regard') { if (regards >= max) continue; regards++; }
    out.push(e);
  }
  out.sort((a, b) => (b.t || 0) - (a.t || 0));
  return out;
}
function memeRegard(a, b) {
  if (!a || !b) return false;
  const nu = (x) => String(x).toLowerCase().replace(/[\d.,%()]+/g, '#')
                     .replace(/[^a-z# ]+/g, ' ').replace(/\s+/g, ' ').trim();
  return nu(a) === nu(b);
}
function journal(quoi, txt, chiffres) {
  if (quoi === 'regard') {
    const p = E.journalStructure.find((x) => x.quoi === 'regard');
    if (p && memeRegard(p.txt, txt)) {
      p.t = Date.now(); p.txt = txt; p.fois = (p.fois || 1) + 1;
      return;
    }
  }
  E.journalStructure.unshift({ t: Date.now(), quoi, txt, chiffres: chiffres || null });
}

/* ---- 1. L'ORDRE DES GARDES ----
 * Les lectures sont paresseuses : on ne paie les donnees d'un garde que si le
 * jeton est arrive jusqu'a lui. Donc un garde qui refuse souvent, pour peu
 * d'appels, fait economiser tous ceux d'apres. C'est exactement le rapport
 * refus/cout, et il se mesure.
 *
 * Le gain n'est pas theorique : moins d'appels par jeton, c'est plus de jetons
 * analyses dans le meme tour, avec les memes services gratuits qui coupent. */
function revoitOrdre(force) {
  if (!force && (E.toursDepuisOrdre || 0) < REPOS_ORDRE_TOURS) return false;
  const gardes = E.roster.filter((a) => a.role === 'garde' && REORDONNABLES.indexOf(a.key) >= 0);
  if (gardes.length < 2) return false;
  const mesure = gardes.map((a) => {
    const vu = E.compteurs[a.key + 'Vu'] || 0;
    const bloque = E.compteurs[a.key + 'Bloque'] || 0;
    const cout = Math.max(1, coutDe(a, null));
    return { a, vu, bloque, taux: vu ? bloque / vu : 0, cout, rendement: vu ? (bloque / vu) / cout : 0 };
  });
  /* ---- UN GARDE PLACE EN DERNIER NE VOIT PRESQUE RIEN ----
   * Releve sur deux tours reels : le Warden et le Whale avaient vu vingt
   * jetons chacun, le Whisper — dernier — en avait vu DEUX. Exiger le meme
   * echantillon de tout le monde avant de bouger revenait a exiger d'un garde
   * qu'il fasse ses preuves sur une place qu'on ne lui donnera jamais : il ne
   * pouvait plus jamais monter, et l'ordre etait gele pour toujours.
   * On classe donc ceux qui ont un echantillon, et on laisse les autres
   * derriere, dans leur ordre actuel. On promeut ce qui est mesure ; on ne
   * retrograde pas sur une absence de mesure. */
  const mesures = mesure.filter((m) => m.vu >= ECHANTILLON_ORDRE);
  const jeunes = mesure.filter((m) => m.vu < ECHANTILLON_ORDRE)
                       .sort((x, y) => (x.a.ordre || 0) - (y.a.ordre || 0));
  if (mesures.length < 2) return false;
  const avant = gardes.slice().sort((x, y) => (x.ordre || 0) - (y.ordre || 0)).map((a) => a.key).join(' → ');
  mesures.sort((x, y) => y.rendement - x.rendement);
  const suite = mesures.concat(jeunes);
  let i = 1;
  for (const m of suite) m.a.ordre = i++;
  const apres = suite.map((m) => m.a.key).join(' → ');
  E.ordreRevu = Date.now();
  E.toursDepuisOrdre = 0;
  if (avant === apres) return false;
  journal('ordre', 'New guard order: ' + apres + ' (was: ' + avant + ')',
    suite.map((m) => ({ agent: m.a.key, refus: Math.round(m.taux * 100) + '%', appels: m.cout,
                        vus: m.vu })));
  return true;
}

/* ---- 2. LA NAISSANCE D'UN SPECIALISTE ----
 * Un agent regarde SA memoire. Une case tres observee mais tres dispersee ne
 * predit rien : il n'y a pas une population dedans, il y en a deux, et la
 * coupe passe au milieu. Le petit recoupe cette case avec un second trait.
 *
 * Le second trait est choisi parmi ceux dont les donnees sont DEJA payees pour
 * ce jeton. Un specialiste qui reclamerait un service de plus augmenterait le
 * cout de chaque jeton analyse — la colonie grandirait en depensant plus, ce
 * qui est le contraire du but. */
const EMOJIS_ENFANTS = ['🔎', '🧭', '🧪', '📐', '🔬', '🧩'];
function chercheCaseFloue() {
  for (const a of E.roster) {
    if (a.role === 'specialiste' || a.role === 'banque' || a.role === 'execution') continue;
    const m = E.memoire[a.key] || {};
    for (const t in m) {
      if (String(t).indexOf('×') >= 0) continue;           /* deja un croisement */
      for (const v in m[t]) {
        const c = m[t][v];
        if (c.n < VARIANCE_MIN_OBS) continue;
        const sd = ecartType(c);
        if (sd === null || sd <= ECART_TYPE_BRUIT) continue;
        return { parent: a, trait: t, valeur: v, n: c.n, sd };
      }
    }
  }
  return null;
}
function traitCompagnon(parent) {
  /* Ceux que le parent paie deja, et qu'il ne regarde pas encore. */
  const payes = besoinsDe(parent);
  const siens = new Set((parent.traits || []).map((s) => nomTrait(s)));
  const libres = [];
  for (const k in TRAITS) {
    if (siens.has(k)) continue;
    const b = TRAITS[k].besoin;
    if (b === null || payes.indexOf(b) >= 0) libres.push(k);
  }
  return libres.length ? libres[0] : null;
}
function engendre() {
  const enfants = E.roster.filter((a) => a.role === 'specialiste');
  if (enfants.length >= ENFANTS_MAX) return null;
  const flou = chercheCaseFloue();
  if (!flou) return null;
  const compagnon = traitCompagnon(flou.parent);
  if (!compagnon) return null;
  const croise = [flou.trait, compagnon];
  const key = flou.parent.key + '-' + nomTrait(croise).replace(/[^a-z0-9]/gi, '');
  if (E.roster.some((a) => a.key === key)) return null;
  const petit = {
    key, nom: flou.parent.nom.split('-')[0] + ' · ' + compagnon,
    emoji: EMOJIS_ENFANTS[enfants.length % EMOJIS_ENFANTS.length],
    couleur: flou.parent.couleur, role: 'specialiste',
    ordre: 90 + enfants.length, parent: flou.parent.key, ne: Date.now(),
    caseSource: { trait: flou.trait, sd: Math.round(flou.sd * 10) / 10 },
    /* Le libelle de la case passe par la table des mots : c'est la meme case
       que celle de la memoire, montree, donc traduite comme les autres. */
    mission: 'Splits « ' + enMots(flou.valeur) + ' » by ' + compagnon
           + ' — the ' + flou.parent.nom.split('-')[0] + '\'s own cut is too scattered there',
    traits: [croise],
  };
  E.roster.push(petit);
  journal('naissance', petit.nom + ' is born: « ' + enMots(flou.valeur) + ' » was seen ' + flou.n
    + ' times with a standard deviation of ' + Math.round(flou.sd)
    + ' points — that cell predicts nothing',
    [{ parent: flou.parent.key, trait: flou.trait, obs: flou.n, ecartType: Math.round(flou.sd) }]);
  return petit;
}

/* ---- 3. ET LE RETRAIT ----
 * Sans lui, « ils peuvent se multiplier » finit en trois cents agents dont
 * aucun ne sait rien. Un specialiste vit s'il fait MIEUX que la case de son
 * parent : moins disperse, sur assez d'observations. Sinon il part, et on
 * ecrit pourquoi. */
function elague() {
  for (const petit of E.roster.filter((a) => a.role === 'specialiste')) {
    const m = E.memoire[petit.key] || {};
    let n = 0, somme = 0, poids = 0;
    for (const t in m) for (const v in m[t]) {
      const c = m[t][v];
      n += c.n;
      const sd = ecartType(c);
      if (sd !== null && c.n >= 4) { somme += sd * c.n; poids += c.n; }
    }
    if (n < 12 || !poids) continue;              /* trop tot pour juger */
    const sien = somme / poids;
    const pere = (petit.caseSource || {}).sd || null;
    if (pere === null) continue;
    if (sien <= pere * 0.85) continue;           /* il fait mieux : il reste */
    E.roster = E.roster.filter((a) => a.key !== petit.key);
    delete E.memoire[petit.key];
    journal('retrait', petit.nom + ' is retired: standard deviation ' + Math.round(sien)
      + ' against ' + Math.round(pere) + ' for its parent\'s cell — it does not cut better',
      [{ agent: petit.key, ecartType: Math.round(sien), parent: Math.round(pere), obs: n }]);
    return petit;
  }
  return null;
}

/* ==========================================================================
 * LA SURVEILLANCE
 *
 * « Je vois qu'il scanne souvent le même. S'il a déjà scanné, ça sert à rien
 *   de l'analyser en boucle. Peut-être le mettre dans une case surveillance
 *   s'il a un potentiel. »
 *
 * Deux sorts, et ils ne se ressemblent pas.
 *
 *   BANNI : le refus portait sur le CONTRAT — honeypot, taxes, pouvoirs du
 *   proprietaire, createur deja connu. Rien de tout cela ne changera : le
 *   jeton n'est plus jamais regarde, et chaque tour economise ses appels.
 *
 *   SURVEILLE : le refus portait sur un ETAT — trop peu de porteurs, note
 *   trop basse, personne ne garde encore. Tout cela change en une heure sur un
 *   jeton de dix minutes. Il est repris quand un signal GRATUIT a bouge — le
 *   flux des pools, qu'on lit de toute facon — ou apres un long moment.
 * ======================================================================== */
/* Les deux vocabulaires, et ce n'est pas un detail de forme : ce motif seul
   separe le BANNI du surveille. Ecrit en francais apres le passage du Warden
   a l'anglais, il ne reconnaissait plus que « honeypot » — le seul mot commun
   aux deux langues. Un contrat qu'on ne peut pas acheter, un auto-destruct,
   une taxe de vente de 42 % : tous repartaient en surveillance, donc relus
   indefiniment, et repayes a chaque reprise. Un etat relu d'avant la bascule
   porte encore les anciennes phrases, elles restent donc reconnues. */
const REFUS_DEFINITIFS = new RegExp([
  'honeypot', 'cannot buy', 'rewrite balances', 'self-destruct', 'per-wallet tax',
  'creator already made', 'transfers can be paused', 'sell tax', 'buy tax',
  'achat impossible', 'proprietaire reecrit', 'auto-destruction', 'taxe par portefeuille',
  'createur deja', 'suspendables', 'taxe vente', 'taxe achat',
].join('|'));

function noteConnu(t, verdict, note) {
  const c = E.connus[t.addr] || (E.connus[t.addr] = { sym: t.sym, vu: 0, ne: Date.now() });
  c.sym = t.sym;
  c.vu++;
  c.dernier = Date.now();
  c.verdict = verdict || null;
  c.note = note === undefined ? null : note;
  c.liq = Math.round(t.liq || 0);
  c.prix = t.prix || 0;
  /* La monnaie de sa paire, pour que la memoire sache qu il n est pas
     achetable : voir `surveilles` et `reprises`. */
  if (t.quote) c.quote = { sym: t.quote.sym, adr: t.quote.adr };
  if (verdict && REFUS_DEFINITIFS.test(verdict)) c.permanent = true;
  if (note !== undefined && note !== null && (c.meilleure === undefined || note > c.meilleure)) c.meilleure = note;
  return c;
}
/* Faut-il payer l'analyse complete de ce jeton ? Rien de ce qui est mesure ici
   ne coute un appel : c'est tout l'interet. */
function doitExaminer(t) {
  const c = E.connus[t.addr];
  if (!c) return { oui: true, pourquoi: 'never seen' };
  if (c.permanent) return { oui: false, pourquoi: 'banned: ' + c.verdict };
  const depuis = Date.now() - (c.dernier || 0);
  /* ---- CELUI QU'ON EST ALLE RECHERCHER EXPRES ----
   * `reprises` ne ramene un jeton que s'il avait frole le seuil, qu'il a
   * maintenant l'age d'etre indexe, et qu'on ne l'a pas redemande depuis vingt
   * minutes. L'ecarter ici pour « rien n'a bouge » reviendrait a payer l'appel
   * qui le ramene puis a jeter ce qu'il rapporte — et ce qui a bouge, c'est
   * justement ce que DexScreener sait de lui, qu'on ne peut pas comparer a
   * l'ancien puisqu'il n'y en avait pas. */
  if (t.origine === 'surveillance')
    return { oui: true, pourquoi: 'picked up again at ' + Math.round((t.minutes || 0)) + ' min' };
  if (depuis >= SURV_MIN_MS) return { oui: true, pourquoi: 'looked at again after ' + Math.round(depuis / 60000) + ' min' };
  if (c.liq > 0 && t.liq >= c.liq * SURV_LIQ)
    return { oui: true, pourquoi: 'liquidity +' + Math.round((t.liq / c.liq - 1) * 100) + '%' };
  if (c.prix > 0 && t.prix >= c.prix * SURV_PRIX)
    return { oui: true, pourquoi: 'price +' + Math.round((t.prix / c.prix - 1) * 100) + '%' };
  return { oui: false, pourquoi: 'already judged ' + Math.round(depuis / 60000) + ' min ago, nothing moved' };
}
/* Ce que la page montre sous « surveillance » : ceux qu'on garde a l'oeil
   parce qu'ils ont frole le seuil, et non ceux qu'on a bannis. */
/* ==========================================================================
 * LA MEMOIRE NE GARDE QUE DES PAIRES ETH
 *
 * « Vérifie que la watchlist fait bien son travail : elle garde en mémoire
 *   des tokens ETH RH. »
 *
 * Releve le 4 septembre : douze places de surveillance, cinq prises par des
 * jetons cotes en META, QQQ, SGOV — une note de 84 a 90, donc « pres du
 * seuil », et pourtant jamais achetables. Et la reprise, qui relit cinq
 * jetons par tour en payant DexScreener, les relisait eux : les meilleures
 * notes d abord, et les leurs etaient bonnes. Cinq places sur douze, et une
 * part des cinq relectures, pour des jetons que le Scout refuserait a coup
 * sur. La memoire garde donc la monnaie de la paire, et ni la surveillance ni
 * la reprise ne s occupent d un jeton dont on sait qu il n est pas cote en
 * ETH — tant que la regle des paires ETH est en vigueur.
 * ======================================================================== */
function achetable(c) {
  return !(pairesEthSeules() && c.quote && coteEnEth(c.quote) === false && !franchissable(c.quote));
}
function surveilles() {
  const out = [];
  for (const addr in E.connus) {
    const c = E.connus[addr];
    if (c.permanent) continue;
    if (!achetable(c)) continue;
    if (!(c.meilleure >= SEUIL - 20)) continue;
    out.push({ addr, sym: c.sym, vu: c.vu, note: c.note, meilleure: c.meilleure,
               dernier: c.dernier, verdict: c.verdict, liq: c.liq });
  }
  out.sort((a, b) => (b.meilleure || 0) - (a.meilleure || 0));
  return out.slice(0, 12);
}


/* ==========================================================================
 * LA SENTINELLE ET LE PROMOTEUR
 *
 * « Un agent en plus qui décide si on prolonge ou pas le trade, et un qui
 *   surveille chaque trade. C'est aussi pour ça que chaque agent doit être
 *   indépendant et apprendre et améliorer son propre travail, pas attendre le
 *   résultat final des trades. »
 *
 * Le defaut vise est reel : jusqu'ici, TOUT le monde apprenait de la meme
 * chose — le rendement final d'une position — et personne ne repondait de ce
 * qu'il faisait lui. Une position ouverte etait ensuite abandonnee a une
 * minuterie : vingt minutes, quoi qu'il arrive entre-temps.
 *
 *   LA SENTINELLE regarde les positions OUVERTES, a chaque tour. Elle coupe
 *   quand le sol se derobe — le prix qui s'effondre, la piscine qui se vide —
 *   sans attendre la fin du compte a rebours. Ses regles de coupe sont dans le
 *   code : c'est une securite, pas une preference. Ce qu'elle APPREND, c'est
 *   ce que valait chaque signal : « quand j'ai vu la piscine perdre la moitie,
 *   la position a fini a -40 % en moyenne, sur onze fois ». Elle repond de ses
 *   propres alertes, pas du resultat global.
 *
 *   LE PROMOTEUR intervient au moment ou une position arrive a terme. Si elle
 *   monte, il peut la PROLONGER d'une duree de plus. Et il apprend sur ce qui
 *   est vraiment son travail : la DIFFERENCE entre ce que la position valait
 *   au moment de sa decision et ce qu'elle a fini par rendre. Prolonger un
 *   gagnant qui redescend est une faute, meme si la position finit positive —
 *   et c'est exactement ce qu'un apprentissage sur le resultat final ne
 *   pourrait pas voir.
 * ======================================================================== */
const CHUTE_COUPE = -35;        /* le prix a perdu plus d'un tiers depuis l'entree */
const LIQ_COUPE = 0.5;          /* ou la piscine a perdu la moitie de son fond */
const PROLONGE_MAX = 3;         /* on ne prolonge pas indefiniment */
/* ==========================================================================
 * LA MAIN DU PROPRIETAIRE SUR LE PAPIER
 *
 * « Il faut qu'on puisse prolonger la position papier pour qu'elle ne se
 *   ferme pas, et que le miroir suive le papier : certains jetons tombent
 *   puis remontent, donc il ne faut pas forcement sortir. Et si on ferme un
 *   trade avec le miroir, il faut que le papier ferme aussi. »
 *
 * Deux gestes, et ils ne s'apprennent pas : ce sont des DECISIONS, prises
 * par une personne, sur le livre que tous les miroirs suivent. Tenir, c'est
 * suspendre la coupe, l'arret suiveur et le gain pris pendant un temps
 * borne — l'echelle continue d'encaisser ses paliers, elle ne ferme rien.
 * Fermer, c'est vendre au prix du moment, ce qui envoie le signal que les
 * miroirs suivent. Le serveur decide QUI a cette main (AI_OWNER) ; ici on
 * ne verifie que le geste. */
const TENUE_MAIN_MAX = 6 * 60;   /* six heures au plus : une tenue sans fin serait une position sans regle */
function tiensParMain(adr, minutes, par) {
  const a = String(adr || '').toLowerCase();
  const p = E.positions.find((x) => x.adr === a);
  if (!p) throw new Error('no open paper position on that token');
  const m = Math.max(5, Math.min(TENUE_MAIN_MAX, Math.round(Number(minutes) || 30)));
  const now = Date.now();
  p.tenuParMain = { jusqua: now + m * 60000, par: par || 'owner', depuis: now };
  /* Le compte a rebours du Closer ne doit pas fermer pendant la tenue. */
  const ouverte = (now - p.t0) / 60000;
  p.tenueMin = Math.max(p.tenueMin || TENUE_DEFAUT_MIN, Math.ceil(ouverte + m));
  /* L'arret suiveur repart du moment de la decision : sinon, au retour des
     regles, il fermerait sur un sommet d'avant la tenue. */
  p.hautR = undefined;
  E.flux.unshift({ sym: p.sym, pool: p.pool, tag: 'open',
    txt: 'HELD by hand for ' + m + ' min · floor cut, trailing stop and gain-taking wait; the ladder still banks its rungs',
    cls: 'n', t: now, par: 'owner' });
  compte('tenuParMain');
  sauve();
  return { adr: a, sym: p.sym, jusqua: p.tenuParMain.jusqua, minutes: m };
}
/* ---- LA PISCINE EST MORTE, ET C'EST LE MIROIR QUI L'A VU ----
 *
 * JACOB, 9 septembre : le papier a ferme a +39,9 % et compte +25,97 $ pendant
 * que le miroir n'obtenait plus RIEN de la meme piscine — 0,000000000000000077
 * ETH pour une tranche. Reserves lues sur la chaine : 0,000005 WETH. La
 * liquidite avait ete retiree cinq minutes apres l'achat, et le prix servi par
 * DexScreener ne le disait pas encore.
 *
 * Un prix de flux est le dernier echange qu'on a vu passer. Ce que la piscine
 * RENDRAIT, elle, se demande au quoteur, et c'est le seul chiffre qui engage
 * quelqu'un. Quand il tombe sous un centieme de ce qui a ete verse, il n'y a
 * plus de marche : la position vaut ce qu'on peut en sortir, c'est-a-dire
 * presque rien, et le papier doit le compter comme tel. La refermer a
 * +39,9 % n'est pas seulement une ligne fausse a l'ecran : les agents
 * APPRENNENT ce trade comme une reussite et le referont.
 *
 * On ne coupe donc pas sur un prix : on ferme sur ce que le devis rend. Et si
 * la position n'est plus ouverte, il n'y a rien a faire — la lecon est deja
 * ecrite, on ne la reecrit pas apres coup. */
/* ==========================================================================
 * CE QUE LE MIROIR A TOUCHE, A COTE DE CE QUE LE PAPIER A COMPTE
 *
 * « Le papier apprend sur des prix. Le miroir connait ce qu'un achat a coute
 *   gaz compris, ce qu'une vente a rendu net de gaz, et l'ecart entre le devis
 *   et le prix obtenu. C'est tout l'ecart entre +119 % affiches et -45 $. »
 *
 * Le papier ne peut pas connaitre ces trois chiffres : il ne signe rien. Il ne
 * faut donc pas qu'il les devine — il faut que celui qui les paie les dise. A
 * chaque fermeture reelle, le miroir renvoie ici son rendement, et on le range
 * A COTE de celui que le papier a compte pour le meme jeton. La difference
 * moyenne des deux, en points, est le cout reel d'un aller-retour sur cette
 * chaine : un chiffre mesure a la place d'une estimation.
 *
 * On ne l'utilise pour rien d'autre pour l'instant. C'est une mesure, pas une
 * regle : la faire entrer dans les decisions avant de savoir ce qu'elle vaut
 * serait exactement l'erreur qu'on repare. Elle s'affiche, elle s'accumule, et
 * elle dira dans quelques jours ce que l'ecran coute vraiment.
 * ======================================================================== */
/* ==========================================================================
 * LE CARNET : UNE LIGNE PAR TRADE, GARDEE
 *
 * « Comment veux-tu t'ameliorer si tu n'enregistres pas toutes les donnees
 *   en memoire ? »
 *
 * La question est juste, et le code lui donnait raison. A chaque fermeture, la
 * colonie mettait a jour des COMPTEURS — tresor, nombre de trades, nombre de
 * gagnants, meilleur multiple — et poussait le rendement dans une liste des
 * soixante derniers. Puis le prix d'entree, le prix de sortie, la duree de
 * detention, le motif de sortie et les traits du jeton disparaissaient.
 * Cinq cent dix-neuf trades avaient eu lieu ; pas un n'etait relisible.
 *
 * Toutes les questions posees cette semaine demandaient exactement ces
 * champs-la : « aurait-il fallu attendre plus longtemps ? », « le moon bag
 * paie-t-il ? », « quelle duree de detention ? », « faut-il entrer dans un
 * creux ? ». A chaque fois il a fallu aller rechercher dehors, sur quelques
 * dizaines de jetons, ce que des centaines de trades deja faits auraient
 * repondu tout seuls.
 *
 * Une ligne par position fermee, donc, avec de quoi reposer n'importe quelle
 * question plus tard — sans rien recalculer a l'avance, parce qu'on ne sait
 * pas encore ce qu'on cherchera. Deux mille lignes : des semaines de trades
 * pour quelques centaines de kilo-octets sur le volume.
 * ======================================================================== */
const CARNET_MAX = Math.max(0, nEnv('CARNET_MAX', 2000));
function noteCarnet(p, prix, r, gainTotal, quand, comment, aberrant) {
  if (!CARNET_MAX) return;
  if (!Array.isArray(E.carnet)) E.carnet = [];
  const reste = p.reste === undefined ? 1 : p.reste;
  E.carnet.unshift({
    sym: p.sym || null, adr: p.adr,
    /* Quand, et combien de temps : la duree est LA question des sorties, et
       c'etait la premiere donnee jetee. */
    t0: p.t0, t: quand, tenue: Math.round((quand - p.t0) / 60000),
    /* Ce qui a ete paye et ce qui a ete rendu. */
    prix0: p.prix0, prix, mise: Math.round((p.mise || 0) * 100) / 100,
    r: Math.round(r * 10) / 10, gain: Math.round(gainTotal * 100) / 100,
    /* Ce qui avait deja ete encaisse en route : une position sortie par
       morceaux ne se lit pas sur son seul reliquat. */
    reste: Math.round(reste * 100) / 100,
    encaisse: Math.round((p.encaisse || 0) * 100) / 100,
    /* QUI a ferme, et pourquoi : c'est ce qui separe une coupe d'un palier. */
    par: (comment && comment.par) || 'closer',
    raison: (comment && comment.raison) || null,
    /* L'etat du jeton a l'achat : sans lui, on ne peut plus demander « quel
       GENRE de jeton a paye ». */
    score: p.score === undefined ? null : p.score,
    traits: p.traits || null,
    liq0: Math.round(p.liq0 || 0), mcAchat: p.mcAchat || 0,
    /* Le cout devise de l'aller-retour a l'achat : la marge se lit contre lui. */
    allerRetour: (typeof p.allerRetour === 'number') ? p.allerRetour : null,
    /* Et quand il manque, le motif et la phrase du quoteur (rapport du 27
       septembre 2026 : 11 achats sur 21 sans devis, raison perdue). */
    devisEchec: p.devisEchec || null,
    /* L'entree devisee sur la chaine (21/10) : le rapport devis / indexeur, et s'il a ete applique. */
    entreeDevis: p.prixDevis ? { ratio: p.prixDevis.ratio, applique: !!p.prixDevis.applique } : null,
    exploration: p.exploration || null,
    tenueBase: p.tenueBase || null,
    /* Une position exploratoire se relit a part : sinon sa duree inhabituelle
       passe pour du bruit dans le carnet. */
    tenueExplore: !!p.tenueExplore,
    /* Une lecture rejetee est une ligne comme une autre : elle dit qu'on a
       perdu le jeton de vue, ce qui est une information sur le jeton. */
    aberrant: aberrant || null,
  });
  if (E.carnet.length > CARNET_MAX) E.carnet.length = CARNET_MAX;
}

/* ---- ET CE QUE LE CARNET REPOND, SANS QU'ON AIT A LE RELIRE A LA MAIN ----
 * Le taux de reussite, le gagnant moyen et le perdant moyen — les trois
 * chiffres qui decident d'une strategie — puis le meme decoupage par DUREE de
 * detention et par MOTIF de sortie. Une strategie ne se juge pas sur sa
 * moyenne : elle se juge sur la forme de sa distribution. */
function bilanDe(l) {
  if (!l.length) return null;
  const g = l.filter((x) => x.r > 0), pp = l.filter((x) => x.r <= 0);
  const moy = (a) => a.length ? Math.round(a.reduce((s, x) => s + x.r, 0) / a.length * 10) / 10 : null;
  return { n: l.length, moyenne: moy(l),
           partGagnantes: Math.round(g.length / l.length * 100),
           gagnantMoyen: moy(g), perdantMoyen: moy(pp),
           /* Ce que la somme des mises a vraiment rendu. Les lignes du carnet
              le portent en dollars ; les fermetures REELLES portent un cout et
              un rendu en ETH, et la difference des deux est le meme chiffre
              dans l'autre monnaie. Sans l'un ni l'autre, nul — et non zero,
              qui se lirait comme « ca n'a rien rapporte ». */
           gain: (() => {
             let d = 0, vu = false;
             for (const x of l) {
               if (typeof x.gain === 'number' && isFinite(x.gain)) { d += x.gain; vu = true; continue; }
               const c = Number(x.cout), r = Number(x.rendu);
               if (isFinite(c) && isFinite(r)) { d += r - c; vu = true; }
             }
             return vu ? Math.round(d * 1e6) / 1e6 : null;
           })() };
}
const CARNET_TENUES = [0, 5, 10, 20, 40, 80];
/* Par cout d'aller-retour devise a l'achat : sous 2 % on paie les frais, au-dela
   de 7 % on paie une piscine mince. C'est ici que se lit ce que le frottement
   fait a la marge — et ce que `ALLER_RETOUR_MAX` devrait valoir. */
const CARNET_ALLER_RETOUR = [0, 2, 4, 7, 12];
/* Par piscine a l'achat : 2 400 est le plancher du 13/09 (a 60 fois 40 $),
   6 000 celui de la mi-journee, 13 000 celui d'avant. */
const CARNET_LIQ = [0, 2400, 6000, 13000, 25000, 100000];
/* Par capitalisation d'achat : la question « 2k-30k, c'est la que sont les
   multiplicateurs » se juge ici, sur des trades faits. Les ombres du 16/09
   disent le contraire (mc 10-25k -6,6 % sur 1 148, 50-100k +35 % sur 478). */
const CARNET_MC = [0, 10000, 25000, 50000, 100000, 500000];
function parTranchesDe(l, champ, bornes) {
  const out = [];
  for (let i = 0; i < bornes.length; i++) {
    const bas = bornes[i], haut = bornes[i + 1];
    const b = bilanDe(l.filter((x) => typeof x[champ] === 'number' && x[champ] >= bas && (haut === undefined || x[champ] < haut)));
    if (b) out.push(Object.assign({ de: bas, a: haut === undefined ? null : haut }, b));
  }
  return out;
}
/* ---- LE CONTEXTE DE MARCHE BTC/ETH A L'OUVERTURE (22/10/2026, marche_contexte.js) ----
 * Demande du proprietaire (21/10) : « si le marche est baissier c'est surement plus complique
 * d'avoir du volume ». Avant d'en faire une regle, on MESURE : le carnet se decoupe par la
 * variation de BTC et d'ETH a l'instant t0 de chaque ligne (24 h et 7 j), calculee A LA VOLEE
 * depuis la serie horaire du fournisseur — rien n'est ecrit dans les lignes, la serie remonte
 * 90 jours et couvre donc les ~300 trades depuis le 14/09. Les tranches (±3 % sur 24 h, ±5 %
 * sur 7 j) sont celles de marche_contexte, CHOISIES, et chaque tranche dit son n.
 * Observation seule : aucune regle d'achat ni de vente ne lit ce contexte. */
const MC = require('./marche_contexte');
let fournisseurMarcheFn = null;
/** Le serveur pose l'instance de marche_contexte : () -> { contexteA, vue } | null. */
function fournisseurMarche(fn) { fournisseurMarcheFn = typeof fn === 'function' ? fn : null; }
function marcheCourant() { try { return fournisseurMarcheFn ? fournisseurMarcheFn() : null; } catch (e) { return null; } }
/** Les lignes `l` par tranche de marche a t0 : { parBtc24h, parBtc7d, parEth24h }, chaque tranche
 *  avec `bilan(lignes)` ; « no market data » compte les lignes que la serie ne couvre pas (jamais
 *  rangees ailleurs). Sans fournisseur : trois listes vides. */
function parMarcheDe(l, bilan) {
  const out = { parBtc24h: [], parBtc7d: [], parEth24h: [] };
  const M = marcheCourant();
  if (!M || typeof M.contexteA !== 'function') return out;
  const G = { btc24h: new Map(), btc7d: new Map(), eth24h: new Map() };
  for (const x of l) {
    let c = null;
    try { c = M.contexteA(x.t0); } catch (e) { c = null; }
    for (const axe in G) { const k = (c && MC.trancheDe(axe, c[axe])) || MC.SANS; (G[axe].get(k) || G[axe].set(k, []).get(k)).push(x); }
  }
  for (const [axe, cle] of [['btc24h', 'parBtc24h'], ['btc7d', 'parBtc7d'], ['eth24h', 'parEth24h']])
    out[cle] = MC.libelles(axe).concat(MC.SANS).filter((k) => G[axe].has(k)).map((k) => Object.assign({ tranche: k }, bilan(G[axe].get(k))));
  return out;
}
function carnetBilan() {
  const l = (E.carnet || []).filter((x) => !x.aberrant && typeof x.r === 'number' && isFinite(x.r));
  if (!l.length) return { n: 0, tout: null, parTenue: [], parSortie: [], parAllerRetour: [] };
  /* Par duree : la question « ferme-t-on trop tot ? » se lit ici, et nulle
     part ailleurs, parce qu'elle demande la tenue de CHAQUE trade. */
  const parTenue = [];
  for (let i = 0; i < CARNET_TENUES.length; i++) {
    const bas = CARNET_TENUES[i], haut = CARNET_TENUES[i + 1];
    const b = bilanDe(l.filter((x) => x.tenue >= bas && (haut === undefined || x.tenue < haut)));
    if (b) parTenue.push(Object.assign({ de: bas, a: haut === undefined ? null : haut }, b));
  }
  /* Par motif : une coupe et un palier ne sont pas la meme decision. */
  const motifs = {};
  for (const x of l) (motifs[x.par] || (motifs[x.par] = [])).push(x);
  const parSortie = Object.keys(motifs).map((k) => Object.assign({ par: k }, bilanDe(motifs[k])))
    .sort((a, b) => b.n - a.n);
  return Object.assign({ n: l.length, tout: bilanDe(l), parTenue, parSortie,
           parAllerRetour: parTranchesDe(l, 'allerRetour', CARNET_ALLER_RETOUR),
           /* Par piscine d'achat : c'est ce qui jugera le plancher a 6 000 $
              contre celui de 13 000 $, sur des trades faits et non sur des ombres. */
           parLiq: parTranchesDe(l, 'liq0', CARNET_LIQ),
           parMc: parTranchesDe(l, 'mcAchat', CARNET_MC),
           /* Les trades SANS devis d'aller-retour, par motif du quoteur : 11 sur
              21 depuis le 23/09 (rapport du 27 septembre 2026), a +52,9 % en
              papier, un gain que le miroir n'a pas pu prendre. Les lignes
              d'avant ce champ n'ont pas de motif : elles restent hors du
              decoupage plutot que d'y entrer sous un motif invente. */
           parDevisManquant: (() => {
             const g = {};
             for (const x of l) if (x.devisEchec && x.devisEchec.motif) (g[x.devisEchec.motif] || (g[x.devisEchec.motif] = [])).push(x);
             return Object.keys(g).map((k) => Object.assign({ motif: k }, bilanDe(g[k]))).sort((a, b) => b.n - a.n);
           })(),
           /* L'essai des jeunes (27/09/2026) contre tout le reste : la ligne qui le jugera. */
           parExploration: (() => {
             const j = l.filter((x) => x.exploration === 'jeune'), autres = l.filter((x) => x.exploration !== 'jeune');
             return [Object.assign({ exploration: 'jeune' }, bilanDe(j) || { n: 0 }), Object.assign({ exploration: 'le reste' }, bilanDe(autres) || { n: 0 })];
           })() },
           /* Par marche a l'ouverture (22/10/2026) : parBtc24h, parBtc7d, parEth24h — voir `parMarcheDe`. */
           parMarcheDe(l, bilanDe));
}

/* ==========================================================================
 * LE CARNET NET DE L'ALLER-RETOUR : LA COLONIE GAGNE-T-ELLE UNE FOIS PAYEE ?
 *
 * Releve du 30 septembre 2026 (`releve.js --depuis 24h`, 300 dernieres lignes du
 * carnet, 13 → 30/09) : les 239 positions qui ont un devis d'aller-retour font
 * +0,37 % BRUT en moyenne, pour un aller-retour devise de 4,79 % : -4,42 % NET.
 * Le reel dit la meme chose par l'autre bout : 287 fermetures, -3,8 % par trade,
 * et sur les 58 dernieres l'ecart reel − papier (-3,6 points) est l'aller-retour
 * (3,05) a 0,55 point pres. Le carnet, lui, ne montrait que le brut (`r` est le
 * prix relu contre le prix d'entree) : la colonie se lisait en gain.
 *
 * Et aucune case ne sauve la mise : sur les 74 cases « agent.trait » a 20
 * positions et plus, 4 sont positives nettes, la meilleure a t = 0,63.
 *
 * Ce bilan ne change RIEN a ce qu'on achete : il dit la verite a cote du brut.
 * Il juge les cases comme les ombres : n ≥ NET_CASE_MIN, et un « edge » seulement
 * au-dessus de la barre du nombre de cases regardees (Bonferroni, 5 %
 * unilateral) avec les deux moities (dans l'ordre du temps) positives. Les
 * lignes SANS devis restent a part : leur cout est inconnu, pas nul. */
const NET_CASE_MIN = 50;   /* sous 50 positions, l'ecart-type d'une case (≈ 20 points) laisse ±5,6 points a 95 % : plus que tout l'aller-retour */
function phiNet(x) { const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2), y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x / 2); return x >= 0 ? (1 + y) / 2 : (1 - y) / 2; }
function barreNet(n) { const c = 0.05 / Math.max(1, n); let a = 0, b = 10; for (let i = 0; i < 60; i++) { const m = (a + b) / 2; if (1 - phiNet(m) > c) a = m; else b = m; } return b; }
function serieNet(v) {
  /* v : rendements nets dans l'ordre du temps */
  const n = v.length; if (!n) return { n: 0 };
  const m = v.reduce((a, x) => a + x, 0) / n;
  const sd = n > 1 ? Math.sqrt(v.reduce((a, x) => a + (x - m) * (x - m), 0) / (n - 1)) : null;
  const h = n >> 1, moy = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null), r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);
  return { n, net: r1(m), t: sd ? Math.round(m / (sd / Math.sqrt(n)) * 100) / 100 : null, moitie1: r1(moy(v.slice(0, h))), moitie2: r1(moy(v.slice(h))) };
}
function carnetNet() {
  const tout = (E.carnet || []).filter((x) => !x.aberrant && typeof x.r === 'number' && isFinite(x.r));
  const l = tout.filter((x) => typeof x.allerRetour === 'number' && isFinite(x.allerRetour)).sort((a, b) => (a.t || 0) - (b.t || 0));
  const sans = tout.filter((x) => !(typeof x.allerRetour === 'number' && isFinite(x.allerRetour)));
  const r1 = (x) => Math.round(x * 10) / 10, moy = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
  const net = (x) => x.r - x.allerRetour;
  const g = serieNet(l.map(net));
  /* Les cases : chaque « agent.trait = valeur » portee par une position. */
  const cases = new Map();
  for (const x of l) for (const ag in (x.traits || {})) for (const k in x.traits[ag]) {
    const cle = ag + '.' + k + ' = ' + x.traits[ag][k];
    (cases.get(cle) || cases.set(cle, []).get(cle)).push(net(x));
  }
  const jugees = [...cases].filter(([, v]) => v.length >= NET_CASE_MIN).map(([cle, v]) => Object.assign({ cle }, serieNet(v)));
  const b = barreNet(jugees.length);
  const prouvees = jugees.filter((c) => c.t != null && c.t >= b && c.moitie1 > 0 && c.moitie2 > 0);
  /* Par marche a l'ouverture (22/10/2026) : le NET par tranche de BTC a t0 (n, net, t, les deux
     moities dans l'ordre du temps), observation seule — voir `parMarcheDe`. */
  const marcheNet = parMarcheDe(l, (v) => serieNet(v.map(net)));
  return {
    n: l.length, brut: l.length ? r1(moy(l.map((x) => x.r))) : null, cout: l.length ? r1(moy(l.map((x) => x.allerRetour))) : null,
    parBtc24h: marcheNet.parBtc24h, parBtc7d: marcheNet.parBtc7d,
    net: g.net === undefined ? null : g.net, t: g.t || null, moitie1: g.moitie1 === undefined ? null : g.moitie1, moitie2: g.moitie2 === undefined ? null : g.moitie2,
    depuis: l.length ? l[0].t0 || l[0].t : null,
    sansDevis: { n: sans.length, brut: sans.length ? r1(moy(sans.map((x) => x.r))) : null },
    cases: { min: NET_CASE_MIN, jugees: jugees.length, positives: jugees.filter((c) => c.net > 0).length, barre: jugees.length ? Math.round(b * 100) / 100 : null,
             prouvees: prouvees.length, meilleures: jugees.sort((x, y) => (y.t || -99) - (x.t || -99)).slice(0, 5) },
  };
}

/* ==========================================================================
 * LE PRIX D'ENTREE DU PAPIER EST CELUI QUE LE MIROIR A PAYE
 *
 * BANGERCAT, 12 septembre, 17 h 32. La page montre :
 *
 *     papier      +43,5 %        (entre au prix relu sur la piscine)
 *     capitalisation  29k → 31k  = +8,8 %
 *     miroir      +0,4 %         (sur son VRAI devis)
 *
 * Trois chiffres pour le meme jeton au meme instant. La relecture avant achat
 * — posee la veille pour corriger le retard du flux — avait rendu un prix 24 %
 * sous le flux. Le miroir, lui, a paye 8 % AU-DESSUS du flux. La relecture a
 * donc donne un prix qu'aucun ordre reel n'a obtenu, et quatre minutes plus
 * tard le papier fermait a +43 % et l'apprenait aux agents. C'est l'ecart de
 * 7,8 points entre papier et reel, vu en train de se fabriquer.
 *
 * Il n'existe qu'un prix d'entree qui ne soit pas une fiction : celui que le
 * miroir a paye. Quand un miroir execute reellement, il le renvoie ici dans la
 * minute qui suit l'ouverture, et le papier l'ADOPTE — `prix0` et la
 * capitalisation d'achat sont recales, l'offre (le nombre de jetons) ne bouge
 * pas puisqu'elle ne depend pas du prix. Le premier miroir qui repond fait
 * foi ; les suivants sont comptes, pas appliques.
 *
 * Deux garde-fous. Un ratio hors de [0,3 ; 3] n'est pas un remplissage, c'est
 * une lecture abimee : on le compte a part et on ne touche a rien. Et si un
 * palier a deja vendu sur l'ancien prix, il est trop tard pour reecrire
 * l'histoire : on note l'ecart, on ne recale pas.
 *
 * Et l'ecart lui-meme est MESURE — moyenne, part au-dessus, pire cas — parce
 * que c'est lui qui dit de combien la relecture, ou le flux, se trompent. La
 * derive flux→relecture affichait -3,5 % ; celle-ci dira relecture→reel.
 * ======================================================================== */
const ENTREE_RATIO_MIN = 0.3, ENTREE_RATIO_MAX = 3;
function noteEntree(ratio) {
  if (!E.entree || typeof E.entree !== 'object') E.entree = { n: 0, s: 0, hausse: 0, pire: 0 };
  const d = (ratio - 1) * 100;
  const T = E.entree;
  T.n++; T.s += d;
  if (d > 0) T.hausse++;
  if (Math.abs(d) > Math.abs(T.pire)) T.pire = Math.round(d * 10) / 10;
}
function entreeReelle(x) {
  if (!x || !x.adr || !(Number(x.prixUsd) > 0)) return false;
  const adr = String(x.adr).toLowerCase();
  const p = E.positions.find((q) => q.adr === adr);
  if (!p || !(p.prix0 > 0)) return false;
  const prixUsd = Number(x.prixUsd);
  const ratio = prixUsd / p.prix0;
  if (!isFinite(ratio) || ratio < ENTREE_RATIO_MIN || ratio > ENTREE_RATIO_MAX) {
    compte('entreeAberrante');
    return false;
  }
  noteEntree(ratio);
  const ecart = Math.round((ratio - 1) * 1000) / 10;
  if (p.prixReel) { compte('entreeDeja'); return false; }           /* le premier miroir fait foi */
  if (p.paliers && Object.keys(p.paliers).length) {                 /* un palier a deja vendu : trop tard */
    p.prixReel = { usd: prixUsd, t: Date.now(), ecart, applique: false };
    compte('entreeTardive');
    return false;
  }
  p.prixPapier = p.prix0;
  p.prix0 = prixUsd;
  p.mcAchat = Math.round((p.mcAchat || 0) * ratio);
  /* Le sommet vu et la trajectoire etaient mesures sur l'ancien prix : ils
     repartent du vrai. */
  p.hautR = undefined;
  p.traj = [];
  p.prixReel = { usd: prixUsd, t: Date.now(), ecart, applique: true };
  compte('entreeReelle');
  E.flux.unshift({ sym: p.sym, pool: p.pool, tag: 'open', cls: 'n', t: Date.now(), par: 'miroir',
    txt: 'a mirror actually paid ' + (ecart >= 0 ? '+' : '') + ecart.toFixed(1)
       + '% vs the paper entry — the paper now starts from that price' });
  sauve();
  return true;
}
/* ---- L'ENTREE PAPIER AU PRIX DEVISE SUR LA CHAINE (21/10/2026) ----
 * Mesure : quand un miroir a VRAIMENT achete, il a paye en moyenne 3,4 % de plus
 * que l'entree du papier, et plus cher dans 82 % des cas (`entree`, n=67, du
 * 13/09 au 02/10). La relecture GeckoTerminal juste avant d'ouvrir (voir
 * `noteDerive`) reste un INDEXEUR : DexScreener avait 30 a 60 s de retard sur la
 * chaine (sonde du 17/10, prix_chaine.js). Or le Cobaye vient de deviser, SUR LA
 * CHAINE, un achat de sonde (MIROIR_SONDE_ETH, 0,01 ETH) dans la meilleure place :
 * c'est le prix qu'un ordre aurait eu a cet instant, frais de la piscine et
 * impact compris. Decision du proprietaire (21/10) : le papier part de ce
 * prix-la. On compare les deux en ETH (le devis en ETH par jeton, l'indexeur en
 * `base_token_price_native_currency`) et on applique le rapport au prix en
 * dollars. Un rapport hors [0,3 ; 3] decrit une lecture abimee : compte, ignore.
 * Un miroir qui achete vraiment ensuite remplace toujours ce prix (`entreeReelle`).
 * COLONIE_ENTREE_DEVIS=observe mesure sans appliquer. */
const entreeDevisMode = () => (String(process.env.COLONIE_ENTREE_DEVIS || '').trim().toLowerCase() === 'observe' ? 'observe' : 'applique');
function entreeDevisee(t, frais) {
  const a = t && t.epreuve && t.epreuve.retour && t.epreuve.retour.achat;
  if (!a || !(a.ethParJeton > 0)) { compte('entreeDevisAbsent'); return null; }
  if (!frais || !(frais.natif > 0)) { compte('entreeDevisSansNatif'); return null; }
  const ratio = a.ethParJeton / frais.natif;
  if (!isFinite(ratio) || ratio < ENTREE_RATIO_MIN || ratio > ENTREE_RATIO_MAX) { compte('entreeDevisAberrante'); return null; }
  if (!E.entreeDevis || typeof E.entreeDevis !== 'object') E.entreeDevis = { n: 0, s: 0, hausse: 0, pire: 0 };
  const T = E.entreeDevis, d = (ratio - 1) * 100;
  T.n++; T.s += d; if (d > 0) T.hausse++;
  if (Math.abs(d) > Math.abs(T.pire)) T.pire = Math.round(d * 10) / 10;
  compte('entreeDevis');
  const base = prixDEntree(t);
  if (!(base > 0)) return null;
  t.prixDevis = { ratio: Math.round(ratio * 10000) / 10000, prixIndexeur: base, applique: entreeDevisMode() === 'applique' };
  if (t.prixDevis.applique) t.prixAchat = base * ratio;
  return ratio;
}
function ecartEntreeDevis() {
  const T = E.entreeDevis;
  return { mode: entreeDevisMode(), n: T ? T.n : 0, moyenne: T && T.n ? Math.round(T.s / T.n * 10) / 10 : null,
           hausse: T && T.n ? Math.round(T.hausse / T.n * 100) : null, pire: T ? T.pire : null };
}
/** Ce que la page montre : de combien le prix reellement paye s'ecarte de
 *  celui que le papier avait booke. */
function ecartEntree() {
  const T = E.entree;
  if (!T || !T.n) return { n: 0, moyenne: null, hausse: null, pire: null };
  return { n: T.n, moyenne: Math.round(T.s / T.n * 10) / 10,
           hausse: Math.round(T.hausse / T.n * 100), pire: T.pire };
}

const REEL_MAX = 200;              /* on garde les dernieres fermetures reelles */
function executionReelle(x) {
  if (!x || !x.adr) return false;
  const r = Number(x.r);
  if (!isFinite(r)) return false;
  const adr = String(x.adr).toLowerCase();
  /* Ce que le PAPIER a compte pour ce meme jeton, s'il l'a encore en memoire :
     c'est la comparaison qui apprend quelque chose, pas le chiffre seul. */
  const s = (E.signaux || []).find((v) => v.k === 'vente' && v.adr === adr && typeof v.r === 'number');
  const papier = s ? s.r : null;
  if (!E.reel || typeof E.reel !== 'object') E.reel = { lignes: [], n: 0, s: 0, nEcart: 0, ecart: 0, nGliss: 0, gliss: 0 };
  const R = E.reel;
  R.n++; R.s += r;
  if (papier !== null) { R.nEcart++; R.ecart += papier - r; }
  if (typeof x.glissement === 'number' && isFinite(x.glissement)) { R.nGliss++; R.gliss += x.glissement; }
  R.lignes.unshift({ sym: x.sym || null, adr, r, papier, glissement: x.glissement === undefined ? null : x.glissement,
                     cout: x.cout || null, rendu: x.rendu || null, pont: !!x.pont, t: Date.now(),
                     /* Le miroir l'envoyait depuis le debut, et on la jetait :
                        c'est pourtant LA donnee qui juge une sortie. */
                     tenue: (typeof x.tenue === 'number' && isFinite(x.tenue)) ? Math.round(x.tenue / 60000) : null,
                     /* L'aller-retour que le miroir avait devise a l'achat, sur sa mise. */
                     allerRetour: (typeof x.allerRetour === 'number' && isFinite(x.allerRetour)) ? x.allerRetour : null });
  if (R.lignes.length > REEL_MAX) R.lignes.length = REEL_MAX;
  compte('executionReelle');
  E.flux.unshift({ sym: x.sym || adr.slice(0, 8), tag: r >= 0 ? 'buy' : 'cut', cls: r >= 0 ? 'up' : 'dn', t: Date.now(),
    txt: 'a mirror actually got ' + (r >= 0 ? '+' : '') + r.toFixed(1) + '% on this one'
       + (papier !== null ? ', the paper counted ' + (papier >= 0 ? '+' : '') + papier.toFixed(1) + '% — ' + Math.abs(papier - r).toFixed(1) + ' points of real cost' : '')
       + (typeof x.glissement === 'number' ? ' · fill ' + (x.glissement >= 0 ? '+' : '') + x.glissement.toFixed(1) + '% off the quote' : ''),
    par: 'miroir' });
  sauve();
  return true;
}
/** Le bilan des fermetures REELLES : les trois chiffres qui decident d'une
 *  strategie, plus le decoupage par duree. C'est le meme calcul que le carnet,
 *  sur l'argent qui a vraiment bouge. */
function bilanReel() {
  const l = (E.reel && E.reel.lignes || []).filter((x) => typeof x.r === 'number' && isFinite(x.r));
  if (!l.length) return { n: 0, tout: null, parTenue: [], parAllerRetour: [] };
  return { n: l.length, tout: bilanDe(l),
           parTenue: parTranchesDe(l, 'tenue', CARNET_TENUES),
           /* Le meme decoupage par frottement, sur l'argent reel : l'aller-retour
              que le miroir a devise sur SA mise, pas sur la sonde. */
           parAllerRetour: parTranchesDe(l, 'allerRetour', CARNET_ALLER_RETOUR),
           ecartParAllerRetour: ecartParAllerRetour(l),
           /* Les fermetures sans aller-retour devise (anterieures a sa transmission, ou
              sans devis) : la tranche ne les voit pas, et il faut savoir combien. */
           sansAllerRetour: l.filter((x) => typeof x.allerRetour !== 'number').length };
}
/* ---- OU SE PERD L'ECART PAPIER → REEL (21/10/2026) ----
 * Releve du 21/10 : 7,3 points d'ecart moyen sur 291 fermetures appariees, et sur les
 * 54 qui portent leur aller-retour, -0,3 % de moyenne reelle a 2-4 % (n=27) contre
 * -16,2 % a 4-7 % (n=19) quand le papier donne +5,5 % et +0,6 % aux memes tranches.
 * Les deux chiffres ne se lisaient jamais cote a cote : par tranche, l'ecart moyen
 * papier moins reel, sur les seules lignes qui ont les deux. Il ne decide rien ; il
 * dit si le plafond d'aller-retour vaut la peine (sous REEL_ASSEZ par tranche, on ne
 * conclut pas : `assez`). */
function ecartParAllerRetour(l) {
  const out = [];
  for (let i = 0; i < CARNET_ALLER_RETOUR.length; i++) {
    const bas = CARNET_ALLER_RETOUR[i], haut = CARNET_ALLER_RETOUR[i + 1];
    const t = l.filter((x) => typeof x.allerRetour === 'number' && x.allerRetour >= bas && (haut === undefined || x.allerRetour < haut)
      && typeof x.papier === 'number' && isFinite(x.papier));
    if (!t.length) continue;
    const ecart = t.reduce((a, x) => a + (x.papier - x.r), 0) / t.length;
    out.push({ de: bas, a: haut === undefined ? null : haut, n: t.length,
               papier: Math.round(t.reduce((a, x) => a + x.papier, 0) / t.length * 10) / 10,
               reel: Math.round(t.reduce((a, x) => a + x.r, 0) / t.length * 10) / 10,
               ecart: Math.round(ecart * 10) / 10, assez: t.length >= REEL_ASSEZ_TRANCHE });
  }
  return out;
}
/* 30 fermetures reelles par tranche avant d'en tirer quoi que ce soit : CHOISI — la page
   refuse deja de conclure sous REEL_ASSEZ (5) pour une ligne entiere ; une tranche qui
   decide d'un plafond d'achat demande davantage. */
const REEL_ASSEZ_TRANCHE = 30;

/** Ce que la page montre : le cout reel, mesure, et sur combien de fermetures. */
function coutReel() {
  const R = E.reel;
  if (!R || !R.n) return { n: 0, moyenne: null, ecart: null, glissement: null, lignes: [] };
  return {
    n: R.n,
    moyenne: Math.round(R.s / R.n * 10) / 10,
    /* Le papier moins le miroir : ce que l'ecran promet de trop, en points. */
    ecart: R.nEcart ? Math.round(R.ecart / R.nEcart * 10) / 10 : null,
    nEcart: R.nEcart,
    glissement: R.nGliss ? Math.round(R.gliss / R.nGliss * 10) / 10 : null,
    /* Soixante, pas huit : une carte qui affiche une moyenne doit pouvoir
       etre verifiee sur ses lignes, et huit ne montraient que quatre jetons. */
    lignes: (R.lignes || []).slice(0, 60),
    /* Le meme decoupage que le carnet, sur l'argent REEL. */
    bilan: bilanReel(),
  };
}

function piscineMorte(adr, part) {
  const a = String(adr || '').toLowerCase();
  const f = Number(part);
  if (!isFinite(f) || f < 0 || f > 1) return false;
  const p = (E.positions || []).find((x) => x.adr === a);
  if (!p) return false;
  const prix = p.prix0 * f;
  const now = Date.now();
  ferme(p, prix > 0 ? prix : p.prix0 * 1e-9, now,
        { par: 'sentinelle', mesure: true,
          raison: 'the pool is dead: a real sale returns ' + Math.round(f * 10000) / 100 + '% of the stake',
          cote: { mc: 0, src: 'pool quote', lu: now } });
  E.positions = E.positions.filter((x) => x !== p);
  compte('piscineMorte');
  sauve();
  return true;
}

async function fermeParMain(adr, par) {
  const a = String(adr || '').toLowerCase();
  const p = E.positions.find((x) => x.adr === a);
  if (!p) throw new Error('no open paper position on that token');
  let d = null;
  try { d = await lisDex(a, { frais: true, pool: p.pool || null }); } catch (e) { d = null; }
  const prix = (d && d.vu && d.prix > 0) ? d.prix : prixFrais(a);
  if (!(prix > 0)) throw new Error('no fresh price to close ' + (p.sym || a) + ' at: try again in a minute');
  const now = Date.now();
  ferme(p, prix, now, { cote: { mc: (d && d.vu && d.mc) || 0, src: (d && d.vu) ? 'DexScreener' : 'last read', lu: now },
                        par: 'owner', raison: 'closed by hand' });
  E.positions = E.positions.filter((x) => x !== p);
  compte('fermeParMain');
  sauve();
  return { adr: a, sym: p.sym, prix };
}

function casSentinelle(p, x) {
  const cas = {};
  const r = (x.prix - p.prix0) / p.prix0 * 100;
  cas.derive = tranche(r, [-35, -10, 10, 40],
    ['effondre', 'en baisse', 'a plat', 'en hausse', 'envole']);
  cas.liq = (p.liq0 > 0 && x.liq > 0)
    ? tranche(x.liq / p.liq0, [0.5, 0.9, 1.5], ['piscine divisee par 2', 'piscine en baisse',
                                                'piscine stable', 'piscine qui grossit'])
    : 'piscine ?';
  return cas;
}
/* La coupe est une SECURITE : elle est dans le code, elle ne s'apprend pas et
   ne se desserre pas. Un systeme qui peut apprendre a ne plus couper sur un
   effondrement l'apprendra un jour, et ce jour-la il perdra tout. */
function dangerSentinelle(p, x) {
  const r = (x.prix - p.prix0) / p.prix0 * 100;
  if (r <= CHUTE_COUPE) return 'down ' + Math.round(-r) + '% since entry';
  if (p.liq0 > 0 && x.liq > 0 && x.liq < p.liq0 * LIQ_COUPE)
    return 'the pool went from $' + Math.round(p.liq0) + ' to $' + Math.round(x.liq);
  return null;
}

/* Le Promoteur : prolonger, ou laisser fermer. Il ne prolonge que ce qui monte
   — prolonger une perdante est de l'esperance, pas une decision — et il
   consulte ce qu'il a appris de ses propres prolongations. */
function casPromoteur(p, r) {
  return {
    gain: tranche(r, [0, 10, 30, 80], ['en perte', 'a peine positive', '+10-30%', '+30-80%', '+80% et plus']),
    note: tranche(p.score || 0, [60, 70, 85], ['note 55-60', 'note 60-70', 'note 70-85', 'note 85+']),
    fois: (p.prolonge || 0) + 'e prolongation',
  };
}
function nObs(agent) {
  const m = E.memoire[agent] || {};
  let n = 0;
  for (const t in m) for (const v in m[t]) n = Math.max(n, m[t][v].n);
  return n;
}
const PROMOTEUR_ESSAIS = 6;   /* de quoi se faire une idee, pas de quoi immobiliser la caisse */

function veutProlonger(p, r) {
  if (r <= 2) return null;                              /* elle ne monte pas : on ferme */
  if ((p.prolonge || 0) >= PROLONGE_MAX) return null;   /* et pas indefiniment */
  const cas = casPromoteur(p, r);
  const gain = ajustementAgent('promoteur', cas);
  if (gain > 0.5) return cas;      /* son releve dit de garder */
  if (gain < -0.5) return null;    /* son releve dit de fermer */

  /* ---- SANS RELEVE, IL N'AFFIRME RIEN — MAIS IL DOIT BIEN APPRENDRE ----
   * Prolonger toutes les hausses « pour voir » immobilisait la caisse entiere :
   * six positions sur six gardees, plus rien qui se ferme, donc plus personne
   * qui apprend quoi que ce soit — l'inverse exact du but. Ne jamais prolonger
   * sans releve est aussi une impasse : il n'aurait jamais de releve.
   * Il essaie donc une fois sur trois, et seulement sur les fortes hausses,
   * jusqu'a s'etre fait une idee. Ensuite c'est son releve qui parle. */
  if (nObs('promoteur') >= PROMOTEUR_ESSAIS) return null;
  if (r < 25) return null;
  E.promoteurEssais = (E.promoteurEssais || 0) + 1;
  return (E.promoteurEssais % 3 === 0) ? cas : null;
}


/* ==========================================================================
 * PRENDRE UN GAIN — ET SAVOIR SI ON A EU RAISON
 *
 * Personne ne prenait de gain. Le Closer tenait sa duree, le Promoteur la
 * prolongeait, la Sentinelle ne coupait que sur un desastre. Une position qui
 * faisait +80 % au bout de six minutes attendait sagement la vingtieme, et ce
 * qu'elle rendait alors n'avait plus grand-chose a voir.
 *
 * ---- LE PROBLEME, C'EST D'APPRENDRE ----
 *
 * Vendre a +40 % et enregistrer « j'ai eu +40 % » n'apprend rien : c'est
 * circulaire. La question est « qu'aurais-je eu en gardant ? », et une fois la
 * position fermee on ne le sait plus.
 *
 * Sauf qu'on continue de lire le marche. On note donc la sortie et on REVIENT
 * voir, au moment ou la position se serait fermee. La lecon est la difference
 * entre ce qu'on a pris et ce qu'on aurait eu — mesuree sur des prix reels,
 * pas sur une simulation. Positive, la Sentinelle a bien fait ; negative, elle
 * a vendu trop tot, et elle le saura.
 *
 * C'est plus lent qu'une regle ecrite a la main. C'est la seule facon d'avoir
 * une regle qui vienne de ce qui s'est reellement passe.
 * ======================================================================== */
const GAIN_EXPLORE = 20;      /* en dessous, il n'y a rien a arbitrer */
const SUITES_MAX = 60;
const SUITE_OUBLI_MS = 4 * 3600e3;

function casSortie(r) {
  return { sortie: tranche(r, [35, 60, 120],
    ['gain pris a +20-35%', 'gain pris a +35-60%', 'gain pris a +60-120%', 'gain pris a +120%']) };
}

/* Faut-il prendre le gain maintenant ? Son propre releve decide ; sans releve
   il essaie une fois sur trois, comme le Promoteur — assez pour apprendre, pas
   assez pour vendre tout ce qui monte. */
/* L'avis, sans le tirage : `sur` quand le releve decide, sinon c'est un essai
   (une fois sur trois). Coupe en deux le 17/10 pour que la lecture de chaine
   (prix_chaine.js) rejoue la MEME regle sans faire avancer le compteur des
   essais — le comportement de `veutPrendre` est inchange. */
function avisDePrise(p, r) {
  if (r < GAIN_EXPLORE) return null;
  const cas = casSortie(r);
  const avis = ajustementAgent('sentinelle', cas);
  if (avis > 0.5) return { cas, sur: true };
  if (avis < -0.5) return null;
  if (nObs('sentinelle') >= 8 && memLit('sentinelle', 'sortie', cas.sortie)) return null;
  return { cas, sur: false };
}
function veutPrendre(p, r) {
  const a = avisDePrise(p, r);
  if (!a) return null;
  if (a.sur) return a.cas;
  E.sortieEssais = (E.sortieEssais || 0) + 1;
  return (E.sortieEssais % 3 === 0) ? a.cas : null;
}

/* On note ce qu'on vient de prendre, et QUAND il faudra revenir voir. */
function noteSuite(p, prix, r, cas, quand, echeance) {
  if (!Array.isArray(E.suites)) E.suites = [];
  E.suites.push({
    adr: p.adr, sym: p.sym, pool: p.pool || null, prix0: p.prix0, rSortie: Math.round(r * 100) / 100,
    cas, t: quand,
    /* Le moment ou la position se serait fermee si on n'avait rien fait —
       ou, pour une coupe, trente minutes plus tard : ce qu'on compare, c'est
       tenir encore un peu contre couper la. */
    echeance: echeance || (p.t0 + (p.tenueMin || TENUE_DEFAUT_MIN) * 60000),
  });
  if (E.suites.length > SUITES_MAX) E.suites = E.suites.slice(-SUITES_MAX);
}

/* ==========================================================================
 * « VEND-ON TROP TOT ? » — LA REPONSE EXISTAIT, ELLE N'ETAIT NULLE PART
 *
 * `regleLesSuites` revient voir chaque sortie a son echeance et calcule
 * exactement le bon chiffre : ce qu'on a pris MOINS ce qu'on aurait eu en
 * tenant. Negatif, on a vendu trop tot. Positif, on a bien vendu. Il partait
 * dans la memoire de la Sentinelle et dans une ligne de flux, puis il etait
 * perdu — aucun total, aucune moyenne, rien a regarder.
 *
 * C'est pourtant LA question posee trois fois cette semaine : « 20 min et on
 * ferme, c'est pas trop court ? », « il aurait pu laisser un moon bag »,
 * « avant on prenait des x2 x5 x10 ». Le banc de rejeu n'y repond qu'avec
 * seize observations sur ce qu'on achete ; ce compteur-ci, lui, porte sur
 * TOUTES les sorties reellement faites, et par TYPE de sortie — parce qu'une
 * coupe et un palier ne se jugent pas ensemble.
 *
 * On ne decide rien avec : on compte. Comme partout ailleurs ici.
 * ======================================================================== */
function noteVerdictSortie(cas, rSortie, rTenu, gain) {
  if (!E.verdicts || typeof E.verdicts !== 'object') E.verdicts = {};
  const k = (cas && cas.sortie) || 'inconnue';
  const v = E.verdicts[k] || (E.verdicts[k] = { n: 0, s: 0, tot: 0, sSortie: 0, sTenu: 0, pire: 0 });
  v.n++; v.s += gain; v.sSortie += rSortie; v.sTenu += rTenu;
  if (gain < 0) v.tot++;
  if (gain < v.pire) v.pire = Math.round(gain * 10) / 10;
}
/** Ce que la page montre : par type de sortie, ce qu'on a pris contre ce qu'on
 *  aurait eu en tenant jusqu'a l'echeance. */
function verdictsDesSorties() {
  const out = [];
  for (const k in (E.verdicts || {})) {
    const v = E.verdicts[k];
    if (!v || !v.n) continue;
    out.push({ sortie: k, n: v.n,
               /* Positif : on a bien vendu. Negatif : on a vendu trop tot, et
                  de combien de points. */
               ecart: Math.round(v.s / v.n * 10) / 10,
               partTropTot: Math.round(v.tot / v.n * 100),
               prisMoyen: Math.round(v.sSortie / v.n * 10) / 10,
               tenuMoyen: Math.round(v.sTenu / v.n * 10) / 10,
               pire: v.pire });
  }
  out.sort((a, b) => b.n - a.n);
  return out;
}

/* Et on revient voir. C'est ici que la lecon se forme. */
function regleLesSuites(marche) {
  if (!Array.isArray(E.suites) || !E.suites.length) return 0;
  const now = Date.now();
  let appris = 0;
  E.suites = E.suites.filter((s) => {
    if (now - s.t > SUITE_OUBLI_MS) return false;     /* on ne poursuit pas indefiniment */
    if (now < s.echeance) return true;                /* pas encore l'heure */
    const brut = marche[s.adr];
    const x = (typeof brut === 'number') ? { prix: brut } : brut;
    if (!x || !(x.prix > 0)) return true;             /* pas de prix relu : on attend */
    /* Ce qu'on aurait VENDU en tenant, pas ce que le prix affichait : c'est la
       meme correction de profondeur que pour les jalons, et elle compte double
       ici — « vendu trop tot » sur une pompe fantome apprend a la Sentinelle
       a ne plus couper. */
    const rTenu = rendementVendable((x.prix - s.prix0) / s.prix0 * 100, x.liq);
    if (!isFinite(rTenu) || rTenu > REND_MAX || rTenu < REND_MIN) return false;
    /* La valeur de la decision : ce qu'on a pris moins ce qu'on aurait eu. */
    const gain = s.rSortie - rTenu;
    apprendAgent('sentinelle', s.cas, gain);
    noteVerdictSortie(s.cas, s.rSortie, rTenu, gain);
    compte('sortiesJugees');
    E.flux.unshift({ sym: s.sym, tag: gain >= 0 ? 'buy' : 'cut',
      txt: 'sold at ' + (s.rSortie >= 0 ? '+' : '') + s.rSortie.toFixed(1) + '%, it was worth '
         + (rTenu >= 0 ? '+' : '') + rTenu.toFixed(1) + '% at the deadline · '
         + (gain >= 0 ? 'sold well' : 'sold too early') + ' by ' + Math.abs(gain).toFixed(1) + ' pts',
      cls: gain >= 0 ? 'up' : 'dn', t: now, par: 'sentinelle' });
    appris++;
    return false;
  });
  return appris;
}


/* ==========================================================================
 * LE LIVRE D'OMBRE : APPRENDRE DE CE QU'ON N'A PAS ACHETE
 *
 * « Fais-lui trader plus de jetons, qu'il en analyse plus, pour s'améliorer
 *   plus vite. »
 *
 * L'intuition est juste, mais le frein n'etait pas le nombre de positions.
 * Il etait dans ce que les agents avaient le droit de voir.
 *
 * ---- LE DEFAUT, ET IL EST STATISTIQUE ----
 *
 * Ils n'apprenaient QUE des jetons achetes. Or un jeton n'est achete que s'il
 * a passe tous les vetos et depasse le seuil : la memoire ne contenait donc
 * que des cas selectionnes par les regles qu'on voulait justement evaluer.
 * C'est un biais de selection dans sa forme la plus pure — le Warden ne
 * pouvait pas savoir si les contrats qu'il bloquait s'effondraient vraiment,
 * puisqu'il ne voyait jamais la suite. Six positions par heure, et aucune
 * information sur les quatre-vingt-quatorze autres jetons examines.
 *
 * ---- CE QU'ON CHANGE ----
 *
 * Chaque jeton ANALYSE laisse une ombre : son prix, ses traits, sa note, et la
 * raison de son refus s'il y en a une. A l'echeance, on relit son prix — le
 * flux des pools le donne gratuitement — et tous les agents d'analyse
 * apprennent de ce qu'il a fait. Achete ou non.
 *
 * C'est legitime parce qu'ils apprennent un POURCENTAGE, pas des dollars : le
 * rendement d'un jeton est le meme qu'on ait mise dessus ou pas. Rien n'est
 * simule, rien n'est suppose ; c'est un prix relu, comme les autres.
 *
 * Le gain est d'un ordre de grandeur : dix a vingt observations par tour au
 * lieu de zero a une, et sur la population ENTIERE au lieu de sa partie deja
 * approuvee.
 *
 * ---- ET LES VETOS SE FONT AUDITER ----
 *
 * C'est la consequence la plus utile. On saura si les jetons refuses pour
 * « un porteur tient 90 % » se sont vraiment effondres, et combien de ceux
 * qu'on a ecartes sont montes. Un veto qui ecarte surtout des gagnants n'est
 * pas une protection, c'est un cout — et jusqu'ici rien n'aurait pu le dire.
 *
 * Les agents qui apprennent de leurs propres DECISIONS — Banquier, Closer,
 * Sentinelle, Promoteur — restent en dehors : une position qu'on n'a pas prise
 * n'a ni mise, ni duree tenue, ni gain pris. Ils n'ont rien a apprendre d'une
 * ombre, et leur en donner melangerait ce qu'on a fait avec ce qu'on aurait pu
 * faire.
 * ======================================================================== */
/* Le dernier horizon est a deux heures : il faut donc garder une ombre assez
   longtemps pour l'atteindre, et il y en a plus a la fois. Vingt jetons par
   tour, un tour toutes les deux minutes et demie, deux heures de suivi : mille
   deux cents suffit largement, et le fichier reste petit. */
/* ---- LE PLAFOND, ET CE QU'IL EFFACAIT ----
 * Releve le 8 septembre, apres quatre heures de rejeu en place : « le rejeu
 * dira » sur les vingt et une lignes de l'audit, zero rejeu compte, et
 * 1 200 ombres en attente — exactement le plafond. La colonie examine
 * trente jetons par tour, un tour fait deux minutes et demie : mille deux
 * cents ombres, c'est cent minutes de vie. Aucune n'atteignait ses cent
 * quatre-vingts minutes, la ou le rejeu avait lieu ; le plafond les
 * effacait avant, sans rien rejouer, et sans le jalon de deux heures.
 * Deux mille quatre cents, c'est deux cents minutes : la derniere
 * echeance est mesuree, et l'ombre part par la porte prevue. Et celle
 * que le plafond pousse quand meme est rejouee sur ce qu'elle a laisse. */
/* ==========================================================================
 * CE QUE LE PRIX BOUGE ENTRE LE FLUX ET L'ACHAT
 *
 * Mesure, et rien d'autre : la moyenne et la part des derives lues au moment
 * d'ouvrir. C'est elle qui dira, dans un jour, ce que la relecture a rattrape
 * — et elle qui dira si le flux est en avance de dix points ou de trente.
 * ======================================================================== */
const DERIVE_MAX = 300;          /* au-dela, c'est une lecture abimee, pas un marche */
function noteDerive(d) {
  if (!E.derive || typeof E.derive !== 'object') E.derive = { n: 0, s: 0, hausse: 0, baisse: 0, pire: 0 };
  const D = E.derive;
  D.n++; D.s += d;
  if (d > 0) D.hausse++; else if (d < 0) D.baisse++;
  if (Math.abs(d) > Math.abs(D.pire)) D.pire = Math.round(d * 10) / 10;
  compte('deriveLue');
}
/** Ce que la page montre : de combien le prix a bouge entre le flux et l'achat. */
function deriveDuPrix() {
  const D = E.derive;
  if (!D || !D.n) return { n: 0, moyenne: null, hausse: null, pire: null };
  return { n: D.n, moyenne: Math.round(D.s / D.n * 10) / 10,
           hausse: Math.round(D.hausse / D.n * 100), pire: D.pire };
}

const OMBRES_MAX = 2400;
const OMBRE_OUBLI_MS = 3 * 3600e3;
const OMBRE_TENUE_MIN = 20;     /* la meme echeance qu'une position, pour comparer ce qui l'est */

function noteOmbre(t, an, refus, quiRefuse) {
  if (!Array.isArray(E.ombres)) E.ombres = [];
  if (!(t.prix > 0) || !an) return;
  /* Ceux qui avaient achete avant ce regard attendent le jugement du jeton —
     au premier regard ou ses trades ont ete lus, jamais pour une observation
     (un jeton trop vieux ne dit rien de qui achete TOT). */
  if (!t.observation && t.trades && t.trades.vu && t.trades.quiAchete) PF.note(t.addr, t.sym, t.trades.quiAchete);
  /* ---- UNE OMBRE PAR JETON ET PAR VERDICT, PAS UNE PAR JETON ----
   * Releve du 13 septembre : 549 achats depuis le 1er, et la ligne de
   * reference « achete ou retenu » — celle contre laquelle TOUTE regle se
   * juge — n'avait que 115 observations, et n'avait pas bouge en treize
   * heures malgre douze achats. Cause : « une seule ombre a la fois par
   * jeton ». Presque tout ce qu'on achete a d'abord ete vu trop jeune et
   * refuse ; l'ombre de ce refus, gardee trois heures, bloquait celle de
   * l'achat. La reference ne recevait que les jetons achetes au premier
   * regard — un achat sur cinq, et pas les memes. Un refus et un achat sont
   * deux verdicts, juges chacun depuis son propre prix : deux ombres. Le
   * meme verdict deux fois, toujours une seule. */
  /* Et pour l'age, une par TRANCHE : le refus a 3 min et le refus a 45 min
     ne mesurent pas la meme chose (voir `bandeAge`). */
  const cleOmbre = !refus ? 'achat' : (REFUS_AGE.test(String(refus)) ? familleRefus(refus) : 'refus');
  if (E.ombres.some((o) => o.adr === t.addr
        && (o.cleOmbre || (o.refus ? 'refus' : 'achat')) === cleOmbre)) return;
  const now = Date.now();
  E.ombres.push({
    adr: t.addr, sym: t.sym, prix0: t.prix, t: now,
    echeance: now + OMBRE_TENUE_MIN * 60000,
    traits: an.traits, score: an.score,
    refus: refus || null, quiRefuse: quiRefuse || null, cleOmbre,
    /* Pris par le quota des jeunes : sa ligne d audit est SEPAREE de la
       reference, sinon on ne pourrait plus comparer les deux. */
    quotaJeune: !!t.quotaJeune,
    /* L'avis du Conseiller sur CE jeton, s'il a ete consulte : c'est lui
       qu'on relira a quinze et a soixante minutes (voir `noteAuditConseil`).
       Garde meme quand le jeton a ete refuse ensuite — un avis favorable sur
       un jeton qu'un veto a ecarte reste un avis a juger. */
    conseil: (t.conseil && t.conseil.avis) ? { avis: t.conseil.avis, points: t.conseil.points } : null,
    /* Hors apprentissage : l'audit oui, les courbes et les agents non. Voir
       `OBS_PAR_TOUR`. */
    hors: !!t.observation,
    /* La piscine par laquelle il est entre : c'est elle qu'on relira quand
       les flux et DexScreener se taisent (voir `secoursOmbres`). */
    pool: t.pool || null,
    /* DexScreener le connaissait-il a l'entree ? C'est ce qui permet, plus
       tard, de distinguer « jamais indexe » de « disparu » (voir
       `regleLesOmbres`). */
    dexVu: !!(t.dex && t.dex.vu),
    /* Ce que la sonde DexScreener a vu d'un jeton refuse « not indexed »
       (voir `sondeDexJeune`) : c'est ce qui decoupe sa ligne d'audit. */
    dexSonde: t.dexSonde ? t.dexSonde.v : null,
    /* Et la sonde des moins de 4 min (voir `sondeDexAge`) : une mesure a cote de l'audit. */
    sondeAge: t.dexSondeAge ? t.dexSondeAge.v : null,
    snipe: t.snipeEpreuve || null,
    /* La case (age×mc) a l'entree : elle sert a netter l'audit du coût
       d'aller-retour mesuré pour cette case (voir `coutCelluleDe`). */
    caseFrott: litTrait(CASE_ESPERANCE_TRAIT, t),
    jalons: {},           /* ce qu'il valait a chaque echeance atteinte */
  });
  if (E.ombres.length > OMBRES_MAX) {
    for (const o of E.ombres.slice(0, E.ombres.length - OMBRES_MAX)) rejoueLOmbre(o);
    E.ombres = E.ombres.slice(-OMBRES_MAX);
  }
}
/* Quand une ombre s'en va — par oubli, par sa derniere echeance, ou poussee
   par le plafond — la strategie est rejouee UNE fois sur ce qu'elle a laisse. */
function rejoueLOmbre(o) {
  if (!o || o.rejouee) return;
  /* ---- CE QU'ON NE PEUT PAS REJOUER SE COMPTE ----
   * Sans l'echeance de reference, il n'y a rien a rejouer — mais il faut que
   * ca se VOIE. C'est en comparant `rejeux` a ce que l'audit montrait qu'on a
   * trouve les deux fuites de la colonne strategie ; sans un compteur en face,
   * l'ecart suivant se cacherait aussi longtemps. */
  if (!o.jalons || o.jalons[HORIZON_REF] === undefined) {
    compte('rejeuSansJalon');
    /* Et sur SA ligne : c'est ce qui dit, par regle, quelle part des refuses
       la part de montees ne voit pas (rapport du 27/09 : 62 % en 76 h). */
    noteSansLecture(cleAudit(o));
    o.rejouee = true;
    return;
  }
  const rs = rejoue(o.jalons);
  if (rs !== null) { noteAuditStrat(cleAudit(o), rs); noteSondeAgeStrat(o, rs); noteSondeSnipeStrat(o, rs); }
  /* Et les jeux concurrents, sur les MEMES jalons : c'est la seule facon de
     les comparer sans qu'aucun ne trade. */
  /* `o.refus` porte la raison qui l'a ecarte, et vaut null quand rien ne l'a
     ecarte : c'est exactement la separation qui compte. */
  const retenu = !o.refus;
  const paire = {};
  for (const v of VARIANTES) {
    const r2 = rejoue(o.jalons, v.E || undefined);
    if (r2 !== null) { noteVariante(v.cle, r2, retenu); paire[v.cle] = r2; }
  }
  if (retenu) noteBancSerie(paire);
  o.rejouee = true;
}

/* ==========================================================================
 * LE BANC DEVIENT JUGEABLE (02/10/2026)
 *
 * Releve du 2 octobre : sur les 195 jetons qu'on aurait achetes, « laisser
 * courir » rend +13,1 % en moyenne contre -4,9 % aux regles en vigueur. Mais
 * le banc ne gardait que des sommes — ni ecart-type, ni ordre dans le temps :
 * ce chiffre n'avait pas de t, et il ne pouvait rien decider. Il rend aussi
 * +4,2 % sur les 70 187 ecartes, ce qui ressemble plus a un biais du rejeu
 * (des jalons espaces, qui ne voient pas ce qui se passe entre deux) qu'a un
 * avantage.
 *
 * On garde donc, pour chaque ombre qu'on AURAIT achetee, les quatre rendements
 * cote a cote, dans l'ordre du temps. Deux lectures en sortent :
 *   - le NET de chaque jeu : rendement moins l'aller-retour moyen mesure sur le
 *     carnet (`carnetNet().cout`) — une sortie qui gagne brut et perd net ne
 *     sert a rien ;
 *   - l'ecart APPARIE avec « en vigueur », sur les MEMES jetons : c'est la seule
 *     question qu'un changement de sortie pose, et l'appariement retire tout ce
 *     qui tient au jeton lui-meme.
 * Un jeu n'est « meilleur » qu'au-dessus de la barre de Bonferroni pour trois
 * comparaisons, avec les deux moities positives et au moins NET_CASE_MIN
 * jetons. Rien n'est applique : le banc compte, il ne trade pas. */
const BANC_SERIE_MAX = 3000;
function noteBancSerie(paire) {
  if (!paire || paire['en vigueur'] === undefined) return;
  if (!Array.isArray(E.bancSerie)) { E.bancSerie = []; E.bancSerieDepuis = Date.now(); }
  E.bancSerie.push({ t: Date.now(), r: paire });
  if (E.bancSerie.length > BANC_SERIE_MAX) E.bancSerie.splice(0, E.bancSerie.length - BANC_SERIE_MAX);
}
function bancMesure() {
  const S = Array.isArray(E.bancSerie) ? E.bancSerie : [];
  const cout = (carnetNet() || {}).cout;
  const barre = Math.round(barreNet(VARIANTES.length - 1) * 100) / 100;
  const jeux = VARIANTES.map((v) => {
    const l = S.filter((x) => typeof x.r[v.cle] === 'number');
    const brut = serieNet(l.map((x) => x.r[v.cle]));
    const net = typeof cout === 'number' ? serieNet(l.map((x) => x.r[v.cle] - cout)) : null;
    const ecart = v.cle === 'en vigueur' ? null
      : serieNet(l.filter((x) => typeof x.r['en vigueur'] === 'number').map((x) => x.r[v.cle] - x.r['en vigueur']));
    const meilleur = !!(ecart && ecart.n >= NET_CASE_MIN && ecart.t != null && ecart.t >= barre
                        && ecart.moitie1 > 0 && ecart.moitie2 > 0);
    return { cle: v.cle, n: l.length, brut: brut.n ? brut.net : null, net: net && net.n ? net : null,
             ecart: ecart && ecart.n ? ecart : null, meilleur };
  });
  return { depuis: E.bancSerieDepuis || null, n: S.length, cout: typeof cout === 'number' ? cout : null,
           min: NET_CASE_MIN, barre, jeux };
}

/* L'audit des vetos : par raison de refus, ce que les jetons ecartes ont fait.
   Un veto qui ecarte surtout des gagnants n'est pas une protection. */
/* ---- UNE REGLE, PAS UN JETON ----
 *
 * La cle de l'audit etait « qui refuse · les quarante premiers caracteres du
 * refus ». Or un refus porte les chiffres DU JETON : « piscine de $4 231 :
 * sous le plancher d'achat ($10 000) ». Chaque jeton fabriquait donc sa propre
 * case, a un seul element, et `auditDesRefus` ecarte tout ce qui a moins de
 * trois observations. Resultat mesure sur la colonie : la regle qui arrete
 * 63 % des jetons — le plancher de liquidite — n'apparaissait PAS UNE FOIS
 * dans le panneau « ce que deviennent les refuses », alors que l'alerte
 * envoyait precisement le lire pour decider s'il fallait la bouger.
 *
 * La regle qu'on veut juger est celle qui reste quand on retire les chiffres.
 * C'est la meme normalisation que les familles de refus de l'alerte, et c'est
 * maintenant la MEME fonction : deux copies auraient fini par diverger, et
 * l'alerte aurait alors nomme une famille introuvable dans le panneau. */
/* ---- UNE REGLE, UNE LIGNE — QUELLE QUE SOIT LA LANGUE OU ELLE A ETE ECRITE ----
 *
 * Releve sur la colonie, dans le panneau des refuses :
 *
 *   62 %  scout · trop jeune (# min) : on attend # h pour        21 jetons
 *   50 %  scout · trop jeune (# min) : on le reprend a # min#…    4 jetons
 *   42 %  scout · trop jeune (# min) : on attend # h pour voir…  19 jetons
 *   60 %  scout · deja +#% en une heure : on paierait l           5 jetons
 *   50 %  scout · already +#% in an hour: we would be paying…     4 jetons
 *
 * Trois lignes pour LA MEME regle d'age, deux pour la meme regle de hausse.
 * Ce n'est pas la colonie qui a change d'avis : c'est la phrase qui a change,
 * d'abord de formulation, puis de langue. La cle etant le texte, chaque
 * reecriture a ouvert une case neuve et coupe les observations en deux.
 *
 * Et l'effet n'est pas cosmetique. Ce panneau existe pour dire si une regle
 * protege ou si elle coute ; quarante-quatre jetons repartis sur trois lignes
 * se lisent comme trois regles tiedes, quand c'est une seule regle massive.
 * Une decision prise la-dessus serait prise sur le mauvais chiffre.
 *
 * On ne garde donc plus la phrase comme identite : on garde LA REGLE. Le motif
 * reconnait les deux langues et toutes les formulations qu'on a ecrites — et
 * le libelle rendu est celui d'aujourd'hui, en anglais. Ce qui n'est reconnu
 * par aucun motif garde son texte, nombres remplaces : une regle nouvelle doit
 * apparaitre telle qu'elle, pas se faire absorber par la voisine. */
const FAMILLES = [
  /* En tete : la phrase du quoteur qu'elle cite peut contenir « not ETH » ou « exit ». */
  [/^no venue can quote a real order/, 'no venue can quote a real order'],
  [/too young|trop jeune/, 'too young: set aside until it has the age'],
  [/cooling down/, 'sold recently: cooling down before buying it again'],
  /* `vetoRentree` (18/10/2026) : la phrase porte le rapport et le prix, la famille non. */
  [/^re-entry at [\d.]+x our lowest earlier entry/, 're-entry far above our earlier entry'],
  [/serial launcher/, 'serial launcher: several launches from the same wallet'],
  [/paying the top|on paierait le sommet|paierait l/, 'already up too far: we would be paying the top'],
  [/already down|deja tombe|deja \-/, 'already down before we even look'],
  [/above the buy ceiling|au-dessus du plafond/, 'cap above the buy ceiling'],
  [/pool: below the buy floor|piscine de \$# sous le plancher|sous le plancher d'achat/,
   'pool below the buy floor'],
  [/cap: below the buy floor|capitalisation .* sous le plancher/, 'cap below the buy floor'],
  [/nothing to sell into|piscine de \$# pour une capitalisation|rien a vendre dedans/,
   'pool too thin for the cap: nothing to sell into'],
  [/not a market any more|ce n'est plus un marche/, 'volume on nothing: that is an exit, not a market'],
  [/no public presence|aucune presence publique/, 'no public presence at all'],
  [/^only \d+ public link/, 'too few public links'],
  [/^too volatile/, 'too volatile'],
  [/not ETH: a real order could not follow it/, 'quoted in something other than ETH'],
  /* Stage 2 (12/12/2026) : l'ombre pre-index — un gradue, prix par GeckoTerminal,
     pas encore sur DexScreener, qui a passe toutes les portes. CAPTURE_PREINDEX=observe. */
  [/^pre-index would-buy/, 'pre-index would-buy'],
  [/not indexed by DexScreener|pas encore verifiable/, 'not indexed by DexScreener yet'],
  [/absent from DexScreener|absent de DexScreener/, 'absent from DexScreener'],
  [/^missing:|^il manque/, 'missing socials'],
  [/score too low|note trop basse/, 'score too low'],
  [/exit is blocked|la sortie est bloquee|lets you in, not out/, 'the exit is blocked'],
  [/holder holds|porteur tient/, 'one holder holds too much'],
  /* « none of them holds it » : la phrase de `vetoWhale` depuis qu'elle est en
     anglais. Le motif ne la reconnaissait pas (rapport du 27/09 : ~27 jetons
     restes sous leur texte brut, « # addresses touched the token… »). */
  [/nobody holds|aucune ne le garde|none of them holds it/, 'nobody holds it'],
  [/single wallet makes|portefeuille fait/, 'one wallet makes most of the volume'],
  [/honeypot/, 'honeypot'],
  [/sell tax|buy tax|taxe vente|taxe achat/, 'tax too high'],
];
/* ==========================================================================
 * L'AGE SE JUGE A SA MARGE, PAS AU PREMIER REGARD
 *
 * Releve du 16 septembre. La ligne « too young » avait 9 700 observations,
 * 8 % de montees, et la borne d'age etait montee a 90 min, son maximum. Or la
 * courbe du trait « age », sur 27 922 ombres, dit : ne de <10 min +1,3 %,
 * 10-30 min +11,4 %, 30 min-2 h +17,3 % (la MEILLEURE tranche), 2-6 h -0,1 %.
 * La borne refusait donc exactement la tranche qui monte le plus.
 *
 * L'explication est dans la mesure elle-meme. Un jeton vu a 3 min est refuse
 * « trop jeune » : son ombre part du prix de la minute 3, et ces jetons-la
 * s'effondrent presque tous. Revu a 45 min et refuse encore (la borne est a
 * 90), il n'avait PAS de seconde ombre — une par jeton et par verdict. La
 * ligne d'audit ne mesurait donc jamais ce que la regle refuse a sa marge,
 * les 60-90 min ; elle mesurait le premier regard, toujours affreux, et la
 * borne montait a chaque revue. Une roue a cliquet, encore.
 *
 * Le refus d'age est donc range par TRANCHE d'age au moment du refus, une
 * ombre par tranche, et la borne se juge sur la tranche juste sous elle. */
/* ==========================================================================
 * LE QUOTA DES JEUNES — UNE BORNE QUI GLISSE NE PEUT PAS FRANCHIR UN CREUX
 *
 * ---- LA MESURE, 20 septembre 2026, 11 354 tours ----
 *
 * La borne d age apprise est montee a CINQUANTE minutes. Voici ce qu elle
 * refuse, par tranche, avec la colonne STRATEGIE — qui ne dit pas « est-ce
 * que ca monte » mais rejoue la sortie complete (paliers, arret suiveur,
 * plancher de coupe, moon bag), donc ce qu on aurait REELLEMENT encaisse :
 *
 *   moins de 10 min   n=297   47 % montent   strategie  +3,1 %   (294 obs)
 *   10-30 min         n= 59   31 %           strategie  +3,6 %   ( 57 obs)
 *   30-60 min         n= 30   27 %           strategie -21,4 %   ( 35 obs)
 *   60-90 min         n= 19   32 %           strategie -10,4 %   ( 20 obs)
 *   reference (ce qu on achete)  n=241   25 % montent
 *
 * ---- LE DEFAUT, ET IL EST STRUCTUREL ----
 *
 * Le desserrage juge la borne sur « la tranche juste sous la borne — ce
 * qu elle refuse a sa marge ». C est juste SI la relation age/rendement est
 * monotone. Elle ne l est pas. La borne est a 50, sa marge est donc la
 * tranche 30-60 : la PIRE du tableau. Elle refuse de se desserrer, et elle a
 * raison sur cette tranche-la.
 *
 * Mais la MEILLEURE tranche est la plus jeune, et une borne qui glisse d un
 * cran a la fois ne peut jamais l atteindre : il faudrait traverser le creux.
 * La colonie est structurellement aveugle a sa meilleure tranche d age.
 *
 * ---- CE QU ON FAIT, ET CE QU ON NE FAIT PAS ----
 *
 * On ne deplace pas la borne : elle a raison a sa marge. On autorise un
 * PETIT NOMBRE d achats par tour dans la tranche que l audit designe, sous la
 * borne — meme geste qu `OBS_VIEUX_PAR_TOUR`, pousse d un cran : celui-la
 * rendait une tranche observable sans rien lui faire acheter, celui-ci la
 * rend mesurable SUR DE L ARGENT.
 *
 * Et c est necessaire, pas seulement plus rapide : les 294 observations de
 * rejeu portent sur les jetons qui ont SURVECU assez longtemps pour laisser
 * des jalons. Un jeton qui s effondre en trois minutes n en laisse aucun. Le
 * +3,1 % est donc optimiste d un montant inconnu, et seul un achat reel le
 * mesure — un achat, lui, ne peut pas ne pas compter.
 *
 * Ces achats portent leur PROPRE ligne d audit (`achete par quota jeune`) :
 * ils ne se melangent pas a la reference, sinon on ne pourrait plus comparer
 * les deux. Si le quota perd, il se referme tout seul (la condition ci-dessous
 * cesse d etre vraie). S il gagne, c est la borne qu il faudra revoir.
 * ======================================================================== */
/* ---- 6 octobre 2026 : le quota passe de 1 a 3 par tour ----
 * Releve en direct (20 453 tours) : la tranche sous la borne d'age (« under 10
 * min », celle qui JUGE ageMin, coincee a son plancher de 4) montre n=2 942
 * (2 043 sur 7 jours), montent 76 % (79 % sur 7 j), strategie rejouee +38 %
 * (+41,5 % sur 7 j) ; la reference « achete ou retenu » monte 26 % (20 % sur
 * 7 j) pour une strategie de 4,1 % (2,1 %). Sur gros echantillon recent, la
 * meilleure tranche d'age reste la plus jeune — et la colonie ne pouvait y
 * entrer qu'au compte-gouttes d'UN achat par tour.
 *
 * On ne touche PAS a la borne (on ne descend pas sous 4 min) : la courbe age→
 * rendement n'est pas monotone (le creux des 30-60 min), et le +strat des
 * jeunes est optimiste d'un montant inconnu — un jeton qui s'effondre en trois
 * minutes ne laisse aucun jalon a rejouer, donc seul un vrai achat le mesure.
 * C'est exactement pourquoi le quota existe. On l'ouvre a 3/tour : trois fois
 * plus vite a mesurer sur de l'argent reel, et toujours self-closing — s'il
 * perd, les quatre conditions ci-dessus cessent d'etre vraies et il se referme
 * seul. Un achat du quota passe quand meme TOUS les autres gardes (cap, piscine,
 * baleine, oracle, epreuve de sortie) : seule la borne d'age est levee pour lui. */
const QUOTA_JEUNE_PAR_TOUR = Math.max(0, nEnv('ACHATS_JEUNES_PAR_TOUR', 3));
/* Sous ce nombre de rejeux, une tranche n est pas une tranche : le quota ne
   s ouvre pas sur une impression. */
const QUOTA_JEUNE_MIN_OBS = Math.max(20, nEnv('ACHATS_JEUNES_MIN_OBS', 100));

const AGE_BANDES = [10, 30, 60, 90];
function bandeAge(minutes) {
  const m = Number(minutes);
  if (!isFinite(m)) return 'too young: set aside until it has the age';
  if (m < AGE_BANDES[0]) return 'too young: under ' + AGE_BANDES[0] + ' min';
  for (let i = 1; i < AGE_BANDES.length; i++)
    if (m < AGE_BANDES[i]) return 'too young: ' + AGE_BANDES[i - 1] + '-' + AGE_BANDES[i] + ' min';
  return 'too young: ' + AGE_BANDES[AGE_BANDES.length - 1] + ' min and more';
}
/** La tranche juste sous la borne : ce que la regle refuse a sa marge. */
function bandeSousLaBorne(ageMin) { return bandeAge(Math.max(0, Number(ageMin) - 0.5)); }

/**
 * LA TRANCHE QUE L AUDIT DESIGNE, sous la borne. Rend son nom, ou `null`.
 *
 * Quatre conditions, et il les faut toutes :
 *   - la tranche est SOUS la borne (sinon on l achete deja) ;
 *   - elle a au moins `QUOTA_JEUNE_MIN_OBS` rejeux de strategie ;
 *   - sa strategie rejouee est POSITIVE (pas seulement « meilleure que ») ;
 *   - et ses jetons montent au moins autant que ce qu on achete, plus la
 *     marge que le moteur exige deja pour dire qu une regle coute.
 * Une seule qui tombe, le quota se referme — sans qu on ait a y toucher.
 */
/**
 * Consomme une place du quota pour ce jeton, s il est dans la bonne tranche
 * et qu il en reste pour ce tour. Rend `true` si la place est prise.
 * Le compteur est PAR TOUR : un quota par heure se lirait comme un quota par
 * tour le jour ou la cadence change.
 */
function quotaJeunePrend(t) {
  const tr = trancheJeuneOuverte();
  if (!tr) return false;
  if (bandeAge(t.minutes) !== tr.nom) return false;
  const q = E.quotaJeune && E.quotaJeune.tour === E.tours ? E.quotaJeune : (E.quotaJeune = { tour: E.tours, n: 0 });
  if (q.n >= QUOTA_JEUNE_PAR_TOUR) return false;
  q.n++;
  t.quotaJeune = true;
  compte('quotaJeune');
  return true;
}

function trancheJeuneOuverte() {
  if (QUOTA_JEUNE_PAR_TOUR <= 0) return null;
  const lignes = auditPourDecider();      /* l'audit entier (27/09), pas le panneau */
  /* Le seuil « coute » du jour, calcule par le moteur lui-meme : une regle
     coute des que ce qu elle ecarte monte autant que ce qu on achete. On ne
     reinvente pas une marge a cote. */
  const S0 = seuilsAudit();
  if (!S0.ref || !S0.ref.n || S0.ref.n < AUDIT_MIN_OBS) return null;
  const borneAge = Number(borne('ageMin')) || 0;
  let meilleure = null;
  for (let i = 0; i < AGE_BANDES.length; i++) {
    /* Le haut de la tranche doit etre sous la borne : une tranche a cheval
       sur elle est deja a moitie achetee, et sa mesure ne dit plus rien. */
    const haut = AGE_BANDES[i];
    if (haut > borneAge) break;
    const nom = i === 0 ? 'too young: under ' + AGE_BANDES[0] + ' min'
                        : 'too young: ' + AGE_BANDES[i - 1] + '-' + AGE_BANDES[i] + ' min';
    const l = lignes.find((x) => x.cle === 'scout · ' + nom);
    if (!l || !l.nStrat || l.nStrat < QUOTA_JEUNE_MIN_OBS) continue;
    if (!(l.strat > 0)) continue;
    const S = seuilsAudit(l.fenetre);    /* la reference de la meme fenetre */
    if (!(l.partMontes >= S.coute)) continue;
    if (!meilleure || l.strat > meilleure.strat) meilleure = { nom, strat: l.strat, n: l.nStrat, part: l.partMontes };
  }
  return meilleure;
}
/* ---- UNE CLE QUI EST DEJA UNE FAMILLE RESSORT TELLE QUELLE ----
 * Rapport du 27 septembre 2026 (bogue du 16/09, 04f5887). `regroupeAudit`
 * repasse chaque cle dans cette fonction a CHAQUE demarrage. Or
 * « too young: under 10 min » ne porte pas de « (N min) » : la fonction la
 * rendait comme « set aside », et chaque deploiement versait les tranches
 * d'age dans la vieille ligne. Mesure : « under 10 min » a n=46 (24/09),
 * 169 (25/09), absente (26/09 11:43), puis 37 ; pendant ce temps « set
 * aside » gagnait 607 observations a 59 % de montees en trois jours, alors
 * qu'aucun refus actuel ne l'alimente. La borne d'age et le quota des jeunes
 * se jugeaient donc sur ce qui s'etait passe depuis le dernier redemarrage.
 * Une tranche (d'age, et de baleine depuis la meme date) ou un libelle de
 * famille est deja normalise : il se rend a lui-meme. */
function estUneTranche(t) {
  return /^too young: (under \d+ min|\d+-\d+ min|\d+ min and more)$/.test(t)
      || /^one holder holds too much: (\d+-\d+%|\d+% and more)$/.test(t)
      || /^not indexed by DexScreener yet: (known, \d+\+ links|known, under \d+ links|unknown to DexScreener)$/.test(t);
}
let LIBELLES_FAMILLES = null;
function estDejaUneFamille(t) {
  if (!LIBELLES_FAMILLES) LIBELLES_FAMILLES = new Set(FAMILLES.map((x) => x[1]));
  return estUneTranche(t) || LIBELLES_FAMILLES.has(t);
}
function familleRefus(r) {
  const t = String(r);
  if (estDejaUneFamille(t)) return t;
  if (/too young|trop jeune/.test(t)) {
    const m = t.match(/\((\d+(?:[.,]\d+)?) min\)/);
    return m ? bandeAge(m[1].replace(',', '.')) : 'too young: set aside until it has the age';
  }
  const f = FAMILLES.find((x) => x[0].test(t));
  if (f) return f[1];
  return t.replace(/\d[\d.,]*/g, '#').replace(/\s+/g, ' ').trim().slice(0, 70);
}

/* ==========================================================================
 * LE CONSEILLER DEVIENT JUGEABLE
 *
 * Releve du 18 septembre 2026 : 1 173 avis rendus depuis le 31 aout, et
 * AUCUNE ligne d'audit. On ne savait donc pas s'il avait raison — ni s'il
 * valait ses appels, ni s'il fallait lui donner plus de poids ou un modele
 * plus cher. « Une regle sans ligne d'audit n'est pas jugeable » : c'est la
 * convention du depot, et elle s'applique d'abord a lui, qui est le seul a
 * porter un avis qu'on ne peut pas relire ligne a ligne.
 *
 * Ce qu'on mesure, et rien de plus : pour chacun de ses trois avis, ce que
 * les jetons ont fait A QUINZE ET A SOIXANTE MINUTES. Deux echeances, pas
 * une : un avis qui separe a quinze minutes et ne separe plus a soixante dit
 * quelque chose sur la TENUE, pas sur le jeton, et l'ecraser sur une seule
 * echeance aurait cache ca.
 *
 * Les memes bornes que `noteAudit` — monte a +20 %, effondre a -30 % — pour
 * que les deux tableaux se lisent l'un a cote de l'autre sans conversion.
 *
 * Sa reference est la SOMME de ses trois avis, et non ce que la colonie
 * achete : il n'est consulte que dans la bande autour du seuil (voir
 * `CONSEIL_MARGE`), donc il ne voit pas la meme population que le reste.
 * Le comparer a une autre ligne serait comparer deux echantillons differents.
 * ======================================================================== */
const CONSEIL_ECHEANCES = [15, 60];
const CONSEIL_AUDIT_MIN = 40;    /* par avis et par echeance : en dessous, on ne conclut pas */
const CONSEIL_SEPARE = 10;       /* points d'ecart de montees entre favorable et defavorable */

function noteAuditConseil(avis, h, r) {
  if (!avis) return;
  if (!E.auditConseil || typeof E.auditConseil !== 'object') E.auditConseil = {};
  const a = E.auditConseil[avis] || (E.auditConseil[avis] = {});
  const c = a[h] || (a[h] = { n: 0, s: 0, montes: 0, effondres: 0 });
  c.n++; c.s += r;
  if (r >= 20) c.montes++;
  if (r <= -30) c.effondres++;
}

/** Ce que l'audit du Conseiller dit, pret a lire. Sous le minimum : rien. */
function auditConseil() {
  const A = E.auditConseil || {};
  const AVIS = ['favorable', 'reserve', 'defavorable'];
  const ligne = (c) => (!c || !c.n) ? null
    : { n: c.n, moyenne: Math.round(c.s / c.n * 10) / 10,
        partMontes: Math.round(c.montes / c.n * 100),
        partEffondres: Math.round(c.effondres / c.n * 100) };
  const lignes = AVIS.map((avis) => {
    const par = {};
    for (const h of CONSEIL_ECHEANCES) par[h] = ligne((A[avis] || {})[h]);
    return { avis, par };
  });
  /* L'ensemble des jetons qu'il a vus : sa propre reference. */
  const ens = {};
  for (const h of CONSEIL_ECHEANCES) {
    const t = { n: 0, s: 0, montes: 0, effondres: 0 };
    for (const avis of AVIS) {
      const c = (A[avis] || {})[h];
      if (c) { t.n += c.n; t.s += c.s; t.montes += c.montes; t.effondres += c.effondres; }
    }
    ens[h] = ligne(t);
  }
  /* ---- LE VERDICT, ET SON REFUS DE CONCLURE ----
   * Il ne dit « il separe » que si, a une echeance au moins, ses favorables
   * montent nettement plus que ses defavorables, ET que les deux cases ont
   * assez d'observations. Autrement il dit combien il en manque. C'est la
   * seule phrase qui autorise a lui donner plus de poids. */
  let verdict = 'unknown', detail = null;
  for (const h of CONSEIL_ECHEANCES) {
    const f = (A.favorable || {})[h], d = (A.defavorable || {})[h];
    if (!f || !d || f.n < CONSEIL_AUDIT_MIN || d.n < CONSEIL_AUDIT_MIN) continue;
    const ecart = Math.round(f.montes / f.n * 100) - Math.round(d.montes / d.n * 100);
    if (ecart >= CONSEIL_SEPARE) {
      verdict = 'separe';
      detail = h + ' min : ' + ecart + ' points de montees en plus quand il est favorable';
      break;
    }
    verdict = 'ne separe pas';
    detail = h + ' min : ' + ecart + ' point(s) d ecart seulement';
  }
  if (verdict === 'unknown') {
    const f = ((A.favorable || {})[CONSEIL_ECHEANCES[0]] || {}).n || 0;
    const d = ((A.defavorable || {})[CONSEIL_ECHEANCES[0]] || {}).n || 0;
    detail = 'il faut ' + CONSEIL_AUDIT_MIN + ' observations par avis : favorable ' + f + ', defavorable ' + d;
  }
  return { echeances: CONSEIL_ECHEANCES, minimum: CONSEIL_AUDIT_MIN, lignes, ensemble: ens, verdict, detail };
}

function noteAudit(cle, r) {
  if (!E.audit || typeof E.audit !== 'object') E.audit = {};
  const a = E.audit[cle] || (E.audit[cle] = { n: 0, s: 0, montes: 0, effondres: 0 });
  a.n++; a.s += r;
  if (r >= 20) a.montes++;
  if (r <= -30) a.effondres++;
  /* La meme observation, dans la fenetre de 7 jours — voir `audit7`. */
  const b = case7(cle);
  b.n++; b.s += r;
  if (r >= 20) b.montes++;
  if (r <= -30) b.effondres++;
}

/* ---- L'AUDIT PAR REGIME DE MARCHE BTC (22/10/2026, observation) ----
 * Mesure du 22/10 : le regime du jour (BTC 24 h < -3 %) est le PIRE mesure
 * sur le carnet des trades faits (net -11,5 % sur 31, t -2,64) et AUCUNE regle
 * ne le lit. `parMarcheDe` ne decoupe que le carnet (les trades faits) ; ici on
 * decoupe l'AUDIT DES OMBRES (tout ce que la colonie examine) par regime, pour
 * savoir si une ligne monte differemment selon le marche. Deux axes seulement,
 * btc24h et btc7d (ceux que le proprietaire regarde), lus a l'instant de
 * l'ombre sur le meme contexte de marche que parMarcheDe. Aucune decision ne
 * lit ceci : accumulateur parallele, meme chiffre net que `noteAudit`. */
const AXES_REGIME = ['btc24h', 'btc7d'];
function noteAuditRegime(cle, r, t0) {
  const M = marcheCourant();
  if (!M || typeof M.contexteA !== 'function' || !Number.isFinite(t0)) return;
  let c; try { c = M.contexteA(t0); } catch (e) { c = null; }
  if (!c) return;
  if (!E.auditRegime || typeof E.auditRegime !== 'object') E.auditRegime = {};
  const R = E.auditRegime[cle] || (E.auditRegime[cle] = {});
  for (const axe of AXES_REGIME) {
    const k = MC.trancheDe(axe, c[axe]) || MC.SANS;
    const A = R[axe] || (R[axe] = {});
    const a = A[k] || (A[k] = { n: 0, s: 0, montes: 0, effondres: 0 });
    a.n++; a.s += r;
    if (r >= 20) a.montes++;
    if (r <= -30) a.effondres++;
  }
}
/** La part de montees de chaque ligne PAR REGIME, comparee a « achete ou
 *  retenu » DU MEME regime ; « unknown » sous AUDIT_MIN_OBS. Observation. */
function auditRegimeVue() {
  const RG = E.auditRegime;
  if (!RG || typeof RG !== 'object') return null;
  const ligne = (cle) => {
    const R = RG[cle]; if (!R) return null;
    const out = {};
    for (const axe of AXES_REGIME) {
      const A = R[axe]; if (!A) continue;
      out[axe] = Object.keys(A).map((k) => { const a = A[k];
        return { tranche: k, n: a.n, moyenne: Math.round(a.s / a.n * 10) / 10,
                 partMontes: a.n ? Math.round(a.montes / a.n * 100) : null,
                 jugeable: a.n >= AUDIT_MIN_OBS };
      }).sort((x, y) => y.n - x.n);
    }
    return out;
  };
  const out = { reference: ligne('achete ou retenu'), lignes: {} };
  for (const cle in RG) if (cle !== 'achete ou retenu') out.lignes[cle] = ligne(cle);
  return out;
}

/* ==========================================================================
 * L'AUDIT SUR 7 JOURS, A COTE DU CUMUL — ET CE QUI N'A JAMAIS ETE JUGE
 *
 * Rapport du 27 septembre 2026. Chaque ligne d'audit est un cumul depuis le
 * 01/09, a travers des seuils qui ont change (capi 30k → 630k → 500k, age
 * 90 → 4, piscine 5k → 13k) : la ligne ne juge pas la regle en vigueur, elle
 * juge une moyenne de regles. Et seuls 38 % des refuses sont juges (10 640
 * avec leur lecture a 30 min contre 17 581 partis sans, en 76 h), sans qu'on
 * sache lesquels : un biais de survie propre a une ligne n'etait pas visible.
 *
 * Donc, par ligne :
 *   — n, montes, strategie sur 7 jours glissants (jours UTC entiers : la
 *     fenetre couvre le jour en cours et les six precedents), a cote du cumul ;
 *   — `sansLecture` : les ombres de cette ligne parties sans lecture a 30 min
 *     (cumul et 7 jours), c'est-a-dire ce que la part de montees ne voit pas.
 *
 * Et les DECISIONS (bornes, seuils du jour, quota des jeunes) :
 *   — lisent l'audit ENTIER (`auditComplet`), plus les 25 lignes du panneau :
 *     la coupe enlevait d'abord les lignes qui protegent (le plancher de
 *     piscine y etait 24e sur 25), et si 25 lignes montaient plus que la
 *     reference, la reference elle-meme disparaissait ;
 *   — gardent le cumul tant que la ligne sur 7 jours ET la reference sur
 *     7 jours n'ont pas chacune au moins `AUDIT7_MIN` = 40 cas. Pourquoi 40 :
 *     separer 26 % (la reference) de 12 % (le seuil « protege ») demande
 *     n ≈ 1,96² × 0,26 × 0,74 / 0,14² = 38 ; a 12 (AUDIT_MIN_OBS), l'intervalle
 *     a 95 % fait ±25 points. La reference sur 76 h n'avait que n=15 : sous 40,
 *     une fenetre ferait basculer les bornes encore plus vite.
 * Aucun seuil ne change : c'est la meme comparaison, sur des chiffres qui
 * decrivent la regle d'aujourd'hui des qu'il y en a assez. */
const AUDIT7_JOURS = 7;
const AUDIT7_MIN = 40;
function jourAudit(t) { return new Date(t).toISOString().slice(0, 10); }
function purge7() {
  if (!E.audit7 || typeof E.audit7 !== 'object') E.audit7 = {};
  const garde = new Set();
  for (let i = 0; i < AUDIT7_JOURS; i++) garde.add(jourAudit(Date.now() - i * JOUR_MS));
  for (const j in E.audit7) if (!garde.has(j)) delete E.audit7[j];
  return E.audit7;
}
function case7(cle) {
  const A = purge7();
  const j = jourAudit(Date.now());
  const J = A[j] || (A[j] = {});
  return J[cle] || (J[cle] = { n: 0, s: 0, montes: 0, effondres: 0 });
}
/** La somme des jours gardes, par ligne. */
function audit7() {
  const A = purge7(), out = {};
  for (const j in A) for (const cle in A[j]) {
    const b = A[j][cle], o = out[cle] || (out[cle] = { n: 0, s: 0, montes: 0, effondres: 0, nStrat: 0, strat: 0, sansLecture: 0 });
    o.n += b.n || 0; o.s += b.s || 0; o.montes += b.montes || 0; o.effondres += b.effondres || 0;
    o.nStrat += b.nStrat || 0; o.strat += b.strat || 0; o.sansLecture += b.sansLecture || 0;
  }
  return out;
}
/** Une ombre partie sans lecture a l'echeance de reference, sur sa ligne. */
function noteSansLecture(cle) {
  if (!E.audit || typeof E.audit !== 'object') E.audit = {};
  const a = E.audit[cle] || (E.audit[cle] = { n: 0, s: 0, montes: 0, effondres: 0 });
  a.sansLecture = (a.sansLecture || 0) + 1;
  const b = case7(cle);
  b.sansLecture = (b.sansLecture || 0) + 1;
}

/* ---- UNE MESURE PRISE AU MAUVAIS MOMENT N'EST PAS UNE MESURE ----
 * Les prix arrivent quand le jeton repasse dans un flux, pas a la seconde
 * voulue. Sans cette borne, un jeton relu pour la premiere fois a quarante
 * minutes remplirait d'un coup les echeances de 5, 15 et 30 minutes avec son
 * rendement a quarante — et les trois courbes seraient fausses, sans que rien
 * ne le signale. Une echeance ratee reste vide. */
function jalonValable(h, age) { return age >= h && age <= h + Math.max(5, h * 0.5); }

/* ---- UNE OMBRE QUI DISPARAIT N'EST PAS UNE OMBRE SANS RESULTAT ----
 *
 * Les lecons disaient que les jetons nes depuis moins de dix minutes, dans
 * une piscine de mille a cinq mille dollars, etaient les meilleurs (+24, +32
 * de moyenne). Et la colonie enchainait les entrees qui perdaient 50 a 90 %
 * en dix minutes. Les deux etaient vrais en meme temps, parce qu'une ombre
 * dont le jeton s'effondrait ne recevait JAMAIS de note : la piscine videe
 * ne repasse dans aucun flux, la relecture ne rend rien, et « non jugee »
 * voulait dire « absente des lecons ». Ne restaient que les survivantes — et
 * les survivantes des jetons de dix minutes sont des fusees. Un biais de
 * survie, au sens propre.
 *
 * Un jeton que DexScreener CONNAISSAIT a l'entree et qui, passe l'echeance de
 * reference, ne repond plus a deux relectures de suite, est note comme
 * effondre. Un jeton que DexScreener n'a jamais indexe reste non juge : son
 * silence ne dit rien de lui. */
const OMBRE_DISPARUE = -95;         /* ce que vaut un jeton dont la piscine s'est evaporee */
const OMBRE_SILENCES = 2;           /* deux relectures muettes de suite, pas une */

/* ---- MESURER AVANT DE CHANGER LA REGLE -95 (22/10/2026, observation) ----
 * La regle « piscine evaporee -> -95 » n'a jamais tire (compteurs.ombreDisparue
 * 0 sur ~145 000 ombres). Hypothese : une ombre VRAIMENT morte (vue par
 * DexScreener a l'entree, avec piscine) est oubliee a 3 h avant d'atteindre les
 * DEUX silences requis, parce qu'elle est relue trop rarement. Avant de toucher
 * la relecture, on MESURE : a l'oubli, combien de silences (`muets`) une telle
 * ombre avait-elle accumules, et avait-elle ete jugee « disparue » ? Si la masse
 * est a 0 ou 1 silence et jamais 2, la regle ne peut pas tirer et le diagnostic
 * tient. Accumulateur pur, aucune decision ne le lit. */
function noteOubli(o) {
  if (!o || o.hors) return;
  const H = E.oubliHist || (E.oubliHist = { dexVuPool: {}, autres: {}, total: 0, disparueAvantOubli: 0, jugeeRef: 0 });
  H.total++;
  if (o.disparue) H.disparueAvantOubli++;
  if (o.jalons && o.jalons[HORIZON_REF] !== undefined) H.jugeeRef++;
  const muets = Math.min(5, (o.muets || 0) + (o.absente || 0));
  const bac = (o.dexVu && o.pool) ? H.dexVuPool : H.autres;
  bac[muets] = (bac[muets] || 0) + 1;
}

function regleLesOmbres(marche) {
  if (!Array.isArray(E.ombres) || !E.ombres.length) return 0;
  const now = Date.now();
  let n = 0;
  const dernier = HORIZONS[HORIZONS.length - 1];
  /* Quand une ombre s en va — par oubli ou parce que sa derniere echeance est
     passee — la strategie est rejouee une fois sur ce qu elle a laisse. */
  const rejoueEtPart = (o) => { rejoueLOmbre(o); return false; };
  E.ombres = E.ombres.filter((o) => {
    if (now - o.t > OMBRE_OUBLI_MS) { noteOubli(o); return rejoueEtPart(o); }
    const age = (now - o.t) / 60000;
    if (!o.jalons) o.jalons = {};
    const brut = marche[o.adr];
    let x = (typeof brut === 'number') ? { prix: brut } : brut;
    /* Vu par DexScreener a l'entree et muet deux fois — ou, quel que soit
       DexScreener, une piscine que GeckoTerminal ne connait plus deux fois de
       suite : les deux disent la meme chose. */
    const evapore = (o.dexVu && (o.muets || 0) >= OMBRE_SILENCES) || (o.absente || 0) >= OMBRE_SILENCES;
    if (!(x && x.prix > 0) && evapore
        && age >= HORIZON_REF && o.jalons[HORIZON_REF] === undefined) {
      /* Jugee au prix d'une piscine vide, a l'echeance de reference, et
         seulement a celle-la : les autres n'ont pas ete mesurees. */
      const r = OMBRE_DISPARUE;
      o.jalons[HORIZON_REF] = r;
      o.disparue = true;
      /* ---- UNE PISCINE EVAPOREE COMPTE POUR LE CONSEILLER, AUX DEUX ----
       * Elle ne remplit que l'echeance de reference — les autres n'ont pas ete
       * mesurees — mais une piscine videe est videe a quinze comme a soixante
       * minutes. L'omettre aurait retire de son releve exactement les rug
       * pulls qu'on lui demande de voir : son tableau aurait eu l'air bien
       * meilleur qu'il n'est. */
      if (o.conseil) for (const h of CONSEIL_ECHEANCES) noteAuditConseil(o.conseil.avis, h, r);
      /* Une ombre d'observation nourrit l'audit, et RIEN d'autre. */
      if (!o.hors) {
        noteProfil(o.traits, HORIZON_REF, r);
        for (const k of apprenants()) if (o.traits && o.traits[k]) apprendAgent(k, o.traits[k], r);
        apprendBase(r);
      }
      compte('jalons');
      /* L'audit (et la reference) se jugent NET du coût d'aller-retour mesuré de
         la case ; les courbes, la memoire des agents et le frottement restent
         BRUTS, eux, pour ne pas se compter deux fois. Voir `coutCelluleDe`. */
      noteAudit(cleAudit(o), r - coutCelluleDe(o));
      noteAuditRegime(cleAudit(o), r - coutCelluleDe(o), o.t);
      noteSondeAge(o, r - coutCelluleDe(o));
      noteSondeSnipe(o, r - coutCelluleDe(o));
      if (!o.hors) PF.juge(o.adr, r, o.t);
      /* Une piscine evaporee : la strategie aurait tout perdu aussi, moins
         ce que les paliers avaient encaisse avant. */
      const rs0 = rejoue(o.jalons);
      if (rs0 !== null) { noteAuditStrat(cleAudit(o), rs0); noteSondeAgeStrat(o, rs0); noteSondeSnipeStrat(o, rs0); o.rejouee = true; }
      compte('ombresJugees'); compte('ombreDisparue');
      n++;
      return age <= dernier + Math.max(5, dernier * 0.5);
    }
    if (x && x.prix > 0) {
      const brutR = (x.prix - o.prix0) / o.prix0 * 100;
      /* Les memes bornes que pour une position : un rapport aberrant ne decrit
         rien, et une lecon tiree d'un chiffre faux se propage a tous les
         jetons qui partagent le trait. */
      /* ---- UNE LECTURE ABERRANTE JETTE LA LECTURE, PAS L'OMBRE ----
       * Elle partait par `return false`, sans passer par le rejeu : 1 390
       * ombres comptees au 18 septembre 2026, chacune emportant ses jalons
       * deja mesures. C'est la seconde fuite de la colonne strategie, et elle
       * est silencieuse — le compteur `ombreAberrante` disait bien qu'on
       * jetait quelque chose, jamais qu'on jetait AUSSI le rejeu.
       * Le rapport aberrant, lui, reste ecarte : il n'entre dans aucun jalon.
       * On rejoue donc sur ce que l'ombre avait deja de valable, comme pour
       * n'importe quel depart. */
      if (!isFinite(brutR) || brutR > REND_MAX || brutR < REND_MIN) { compte('ombreAberrante'); return rejoueEtPart(o); }
      /* ---- ET CE QU'ON POURRAIT VRAIMENT EN SORTIR ----
       * Le prix seul a fait apprendre +1158 % sur une piscine videe. Le jalon
       * est donc borne par la profondeur, avec la liquidite lue a cote du prix
       * — voir `rendementVendable`. TOUT ce qui suit s'apprend sur ce
       * chiffre-la : les courbes de traits, la memoire des agents, l'audit des
       * refus et le rejeu. */
      const r = rendementVendable(brutR, x.liq);
      for (const h of HORIZONS) {
        if (o.jalons[h] !== undefined) continue;
        if (!jalonValable(h, age)) continue;
        o.jalons[h] = Math.round(r * 10) / 10;
        if (!o.hors) noteProfil(o.traits, h, r);
        /* L'audit du Conseiller, a SES echeances. Il recoit aussi les ombres
           d'observation : son avis a ete rendu de la meme facon sur elles. */
        if (o.conseil && CONSEIL_ECHEANCES.indexOf(h) >= 0) noteAuditConseil(o.conseil.avis, h, r);
        compte('jalons');
        /* L'echeance de reference est la seule qui nourrisse la memoire des
           agents et l'audit des vetos : sinon le meme jeton compterait cinq
           fois, et les cases gonfleraient sans qu'on ait vu cinq jetons. */
        if (h === HORIZON_REF) {
          if (!o.hors) {
            for (const k of apprenants()) if (o.traits && o.traits[k]) apprendAgent(k, o.traits[k], r);
            apprendBase(r);
          }
          /* NET du coût d'aller-retour mesuré de la case (l'audit et la
             reference seulement ; les courbes/agents/frottement restent bruts). */
          /* `cleAudit`, comme la piscine evaporee et le rejeu : la cle etait
             recalculee ici a la main, sans le decoupage « not indexed » de la
             sonde (27/09) ni la ligne propre du quota des jeunes — que
             `cleAudit` separe de la reference depuis le 20/09 (quota : 0
             achat au 26/09, donc aucune observation deplacee). */
          noteAudit(cleAudit(o), r - coutCelluleDe(o));
          noteAuditRegime(cleAudit(o), r - coutCelluleDe(o), o.t);
          noteSondeAge(o, r - coutCelluleDe(o));
          noteSondeSnipe(o, r - coutCelluleDe(o));
          /* Les acheteurs d'avant le regard recoivent le rendement BRUT
             vendable, comme les agents : le cout d'aller-retour est le notre. */
          if (!o.hors) PF.juge(o.adr, r, o.t);
          compte('ombresJugees');
          n++;
        }
      }
    }
    /* On la garde tant qu'une echeance reste atteignable — et quand elle
       part, on rejoue la strategie sur ce qu'elle a laisse. */
    if (age <= dernier + Math.max(5, dernier * 0.5)) return true;
    return rejoueEtPart(o);
  });
  return n;
}

/* ==========================================================================
 * CE QUE LA STRATEGIE AURAIT FAIT, PAS CE QUE LE JETON A FAIT
 *
 * L'audit notait un jeton ecarte sur son rendement brut a trente minutes.
 * Releve du 8 septembre : « paying the top » ecartait 556 jetons a +43 %
 * de moyenne, dont 41 % effondres. Brut, on ne peut pas dire si la regle
 * coute ou protege : la colonie ne tient pas un jeton a trente minutes,
 * elle encaisse par paliers, suit le plus haut, et coupe sur un
 * effondrement. On rejoue donc l'echelle, l'arret suiveur et la coupe sur
 * les jalons de l'ombre — cinq points, pas un chemin : entre deux jalons on
 * suppose un passage monotone, un palier franchi est encaisse AU palier
 * (prudent, jamais au-dessus), et l'arret suiveur ne se declenche que sur
 * un jalon lu. Le chiffre est une borne basse honnete de ce que la colonie
 * aurait fait, et c'est lui qui juge la regle desormais, a cote du brut.
 * ======================================================================== */
/* ==========================================================================
 * UN GAIN QU'ON NE PEUT PAS VENDRE N'EST PAS UN GAIN
 *
 * JACOB, 9 septembre. Le papier ferme a +39,9 % et compte +25,97 $ ; le miroir,
 * au meme instant, n'obtient plus RIEN de la meme piscine. Reserves lues sur la
 * chaine : 0,000005 WETH. Deux heures plus tard, les chandelles de cette piscine
 * affichent encore +1158 % — des echanges minuscules dans un carnet vide font
 * bouger un prix sans qu'il y ait de quoi sortir.
 *
 * Ce prix-la n'est pas seulement faux a l'ecran : il entre dans TOUT ce que la
 * colonie apprend. Les jalons des ombres nourrissent les courbes de traits,
 * l'audit des refus et le rejeu de la strategie. Une pompe fantome apprend donc
 * aux agents a acheter ce qui monte sans etre vendable — exactement l'erreur qui
 * coute de l'argent.
 *
 * On borne donc chaque jalon par la PROFONDEUR de sa piscine, avec le seul
 * chiffre deja lu a cote du prix : la liquidite. Sur une courbe a produit
 * constant, vendre une position qui vaut V dans une piscine de liquidite L rend
 * V / (1 + 2V/L) — c'est de l'arithmetique sur la courbe, pas une estimation.
 * Sur une piscine profonde, la correction est invisible : 40 $ dans 20 000 $ de
 * liquidite perdent deux dixiemes de point. Sur une piscine videe, elle ramene
 * le gain a la perte qu'il est.
 *
 * Elle ne s'applique QUE si la liquidite a ete lue. Sans elle, on ne corrige
 * rien : borner avec un chiffre qu'on n'a pas serait fabriquer l'inverse du
 * defaut qu'on repare.
 * ======================================================================== */
const MISE_OMBRE = 30;              /* la taille d'une position, en dollars : c'est ce que le Banquier pose */
const OMBRE_LIQ_MORTE = 200;        /* sous ce fond, il n'y a plus de marche du tout */
function rendementVendable(r, liq) {
  const d = vendableDetail(r, liq);
  if (d.fantome) compte('jalonFantome');
  if (d.rabote) compte('jalonRabote');
  return d.v;
}
/* La meme arithmetique, sans compteur : les ombres du signal du brief
   (`regleLesSmart`) la lisent sans toucher aux compteurs de la colonie. */
function rendementVendablePur(r, liq) { return vendableDetail(r, liq).v; }
function vendableDetail(r, liq) {
  if (!isFinite(r)) return { v: r };
  if (typeof liq !== 'number' || !isFinite(liq) || liq < 0) return { v: r };   /* non lue : on ne corrige pas */
  if (liq < OMBRE_LIQ_MORTE) return { v: OMBRE_DISPARUE, fantome: true };
  const V = MISE_OMBRE * (1 + r / 100);
  if (!(V > 0)) return { v: r };
  const rendu = V / (1 + 2 * V / liq);
  const rv = (rendu - MISE_OMBRE) / MISE_OMBRE * 100;
  return { v: Math.round(rv * 10) / 10, rabote: r - rv >= 10 };
}

/* ==========================================================================
 * TROIS JEUX DE REGLES QUI COURENT EN MEME TEMPS
 *
 * « Faire mesurer par la colonie elle-meme, sur chaque ombre, ce que donneraient
 *   deux ou trois jeux de regles concurrents. »
 *
 * Le rejeu existait deja, mais il ne rejouait QUE la strategie en vigueur : il
 * disait ce qu'un refus avait coute, jamais si une autre sortie aurait fait
 * mieux. Mesure a la main le 9 septembre sur seize trades, avec les frais
 * reels : les regles actuelles rendent -52 $ la ou des paliers plus hauts et un
 * arret suiveur large rendent +86 $. Mais tout le gain tenait sur trois trades,
 * et seize trades ne decident de rien.
 *
 * Chaque ombre qui s'en va rejoue donc TOUS ces jeux, pas seulement celui du
 * jour. En quelques jours, la comparaison porte sur des centaines de jetons au
 * lieu de seize — et c'est elle, pas moi, qui dira lequel change quelque chose.
 * Rien n'est applique automatiquement : ces jeux ne decident aucun trade, ils
 * comptent. Le jour ou l'un gagne nettement, le changer sera une decision, prise
 * sur des chiffres.
 * ======================================================================== */
const VARIANTES = [
  { cle: 'en vigueur', quoi: 'the rules actually trading today' },
  /* Ne rien prendre avant +50 %, et laisser cent points de recul : c'est la
     forme qui gagnait a la main, celle qui accepte dix petites pertes pour un
     gros mouvement. */
  { cle: 'paliers hauts', quoi: 'rungs at +50% and +150%, trailing stop 100 pts, cut at -20%',
    E: { actif: true, p1: 50, v1: 30, p2: 150, v2: 30, p3: 0, v3: 0,
         suivDepart: 10, suivEcart: 100, suivSerre: 100, suivSerreA: 40, coupe: 20 } },
  /* Et la forme extreme : aucun palier, on ne sort que sur le recul ou la
     coupe. Elle borne ce que « laisser courir » peut rapporter. */
  { cle: 'laisser courir', quoi: 'no rungs at all, trailing stop 100 pts, cut at -15%',
    E: { actif: true, p1: 0, v1: 0, p2: 0, v2: 0, p3: 0, v3: 0,
         suivDepart: 10, suivEcart: 100, suivSerre: 100, suivSerreA: 40, coupe: 15 } },
  /* « Il a scalpe la chart, il aurait pu laisser un moon bag. » Le meme scalp
     qu'aujourd'hui, mais un cinquieme de la position n'est vendu par rien et
     sort au dernier jalon. C'est le seul changement teste a la main qui
     ameliore la moyenne ET la mediane. */
  { cle: 'scalp + moon bag', quoi: 'today rungs and trailing stop, but 20% of the position is never sold and rides to the end',
    E: { actif: true, p1: 15, v1: 35, p2: 40, v2: 35, p3: 80, v3: 20,
         suivDepart: 10, suivEcart: 20, suivSerre: 10, suivSerreA: 40, coupe: 20, moon: 0.20 } },
];
/* ---- ET SEPARE SELON QU'ON L'AURAIT ACHETE OU NON ----
 *
 * Le banc rejouait toutes les ombres dans le meme sac. Or une ombre est posee
 * sur CHAQUE jeton examine, pas seulement sur ceux qu'on achete — et on en
 * refuse environ trente-neuf sur quarante. La moyenne du banc etait donc celle
 * du jeton moyen de la chaine, pas celle de nos trades : -9,7 % sur 824 rejeux
 * ne dit rien de nos sorties, il dit que le memecoin moyen perd.
 *
 * Et l'audit des refus dit precisement pourquoi ce melange trompe : ce que le
 * plancher ecarte monte dans 4 % des cas, ce qu'on achete dans 36 %. Ce sont
 * deux populations sans rapport. Une sortie reglee pour la premiere n'a aucune
 * raison d'etre la bonne pour la seconde : sur du rebut, tout ce qui vend tot
 * perd, et « laisser courir » gagne en ne coupant qu'une fois ; sur ce qu'on
 * achete, la question est renversee.
 *
 * On tient donc les deux comptes separement. Celui qui decide d'un changement
 * de sortie est « ce qu'on aurait achete », et lui seul. L'autre reste affiche
 * parce qu'il repond a une autre question — ce que nos filtres laissent passer
 * a cote — mais il ne commande rien.
 *
 * Le comparatif reste valable dans les deux colonnes pour une raison qui ne
 * depend pas de la population : les jeux rejouent LES MEMES jalons du MEME
 * jeton. Ce qui les separe est la regle de sortie et rien d'autre. */
function noteVariante(cle, rs, retenu) {
  if (!E.variantes || typeof E.variantes !== 'object') E.variantes = {};
  const v = E.variantes[cle] || (E.variantes[cle] = { n: 0, s: 0, gagnantes: 0, meilleur: 0 });
  v.n++; v.s += rs;
  if (rs > 0) v.gagnantes++;
  if (rs > v.meilleur) v.meilleur = Math.round(rs * 10) / 10;
  const cle2 = retenu ? 'retenus' : 'ecartes';
  const b = v[cle2] || (v[cle2] = { n: 0, s: 0, gagnantes: 0 });
  b.n++; b.s += rs;
  if (rs > 0) b.gagnantes++;
}
/** Le resume d'un sous-compte, ou null tant qu'il est vide. */
function resumeBanc(b) {
  if (!b || !b.n) return null;
  return { n: b.n, moyenne: Math.round(b.s / b.n * 10) / 10,
           partGagnantes: Math.round(b.gagnantes / b.n * 100) };
}
/** Ce que la page montre : chaque jeu, sa moyenne, sa part de gagnantes. */
function bancsDEssai() {
  const out = [];
  for (const v of VARIANTES) {
    const c = (E.variantes || {})[v.cle];
    if (!c || !c.n) { out.push({ cle: v.cle, quoi: v.quoi, n: 0, moyenne: null, partGagnantes: null, meilleur: null,
                                 retenus: null, ecartes: null }); continue; }
    out.push({ cle: v.cle, quoi: v.quoi, n: c.n,
               moyenne: Math.round(c.s / c.n * 10) / 10,
               partGagnantes: Math.round(c.gagnantes / c.n * 100),
               meilleur: c.meilleur,
               /* Le seul des deux qui puisse decider d'un changement de sortie. */
               retenus: resumeBanc(c.retenus),
               ecartes: resumeBanc(c.ecartes) });
  }
  return out;
}

function rejoue(jalons, E2) {
  E2 = E2 || echelle();
  const hs = Object.keys(jalons || {}).map(Number)
    .filter((h) => isFinite(h) && typeof jalons[h] === 'number' && isFinite(jalons[h])).sort((a, b) => a - b);
  if (!hs.length) return null;
  /* ---- LE MOON BAG ----
   * « Il est rentre et a scalpe la chart, il aurait pu laisser un moon bag. »
   * Une part de la position n'est vendue par RIEN : ni palier, ni arret
   * suiveur, ni coupe. Elle sort au dernier jalon connu. Sur une distribution
   * ou trois jetons sur seize font +200 a +600 %, cette part coute presque
   * rien sur les perdants et rapporte tout sur les gagnants. Mesure a la main
   * le 9 septembre : 20 % gardes font passer les regles actuelles de -13 $ a
   * +6 $ sur seize trades, et ameliorent AUSSI la mediane — la seule idee
   * testee qui fasse les deux. */
  const moon = (typeof E2.moon === 'number' && E2.moon > 0) ? Math.min(0.9, E2.moon) : 0;
  let reste = 1 - moon, realise = 0, haut = 0;
  const pris = {};
  const niveaux = [{ k: 1, a: E2.p1, v: E2.v1 }, { k: 2, a: E2.p2, v: E2.v2 }, { k: 3, a: E2.p3, v: E2.v3 }];
  const arrondi = (x) => Math.round(x * 100) / 100;
  /* La coupe de la Sentinelle est dans le code pour la strategie en vigueur ;
     un jeu de regles concurrent peut en proposer une autre — c'est justement
     ce qu'on mesure. */
  const coupe = (typeof E2.coupe === 'number' && isFinite(E2.coupe)) ? -Math.abs(E2.coupe) : CHUTE_COUPE;
  const dernier = jalons[hs[hs.length - 1]];
  const finMoon = moon * dernier;      /* le moon bag ne sort qu'au bout, quoi qu'il arrive */
  for (const h of hs) {
    const r = jalons[h];
    if (r <= coupe) return arrondi(realise + reste * r + finMoon);
    if (E2.actif) {
      for (const n of niveaux) {
        if (pris[n.k] || !(n.a > 0) || r < n.a) continue;
        pris[n.k] = true;
        const part = Math.min(reste, n.v / 100);
        realise += part * n.a; reste -= part;
      }
      if (reste <= 0.001) return arrondi(realise + finMoon);
      if (r > haut) haut = r;
      if (haut >= E2.suivDepart) {
        const ecart = haut >= E2.suivSerreA ? E2.suivSerre : E2.suivEcart;
        if (r <= haut - ecart) return arrondi(realise + reste * r + finMoon);
      }
    }
  }
  return arrondi(realise + reste * dernier + finMoon);
}
/* ---- LA BALEINE, PAR TRANCHE (27 septembre 2026) ----
 * Le seuil de 50 % (`vetoWhale`, ecrit en dur) n'a jamais ete mesure par
 * tranche : une seule ligne pour tout ce qui depasse 50 %. Sa ligne dit 10 %
 * de montees et 1,6 % d'effondres sur toute la vie (n=2 109) — des jetons
 * endormis — et 28 % sur les 3 derniers jours (n=496), la reference. Juste en
 * dessous, 30-50 %, +2,5 % (n=1 373) ; au-dessus, +4,5 % (n=2 126). Rien ne
 * suggere de le baisser ; on le rend jugeable. La ligne se decoupe donc en
 * 50-70, 70-90 et 90 % et plus, comme l'age (voir `bandeAge`), et ces cles
 * survivent au regroupement (`estUneTranche`). Le seuil ne bouge pas. */
const BALEINE_TRANCHES = [50, 70, 90];
function bandeBaleine(p) {
  const v = Number(p);
  if (!isFinite(v)) return null;
  for (let i = 1; i < BALEINE_TRANCHES.length; i++)
    if (v < BALEINE_TRANCHES[i]) return BALEINE_TRANCHES[i - 1] + '-' + BALEINE_TRANCHES[i] + '%';
  return BALEINE_TRANCHES[BALEINE_TRANCHES.length - 1] + '% and more';
}
function trancheBaleineDe(refus) {
  const m = /holder holds (\d+(?:\.\d+)?)% of/.exec(String(refus || ''));
  return m ? bandeBaleine(parseFloat(m[1])) : null;
}
function cleAudit(o) {
  /* Le quota a sa propre ligne : melangee a la reference, elle deplacerait le
     seuil contre lequel elle est justement jugee. */
  if (!o.refus) return o.quotaJeune ? 'achete par quota jeune' : 'achete ou retenu';
  const f = familleRefus(o.refus);
  /* Les sous-lignes du 27/09 : la baleine par tranche, « not indexed » par
     ce que la sonde DexScreener a vu. */
  if (f === 'one holder holds too much') {
    const tb = trancheBaleineDe(o.refus);
    if (tb) return (o.quiRefuse || 'refus') + ' · ' + f + ': ' + tb;
  }
  if (o.dexSonde && f === NON_INDEXE && SONDE_DEX_LIGNES[o.dexSonde])
    return (o.quiRefuse || 'refus') + ' · ' + f + ': ' + SONDE_DEX_LIGNES[o.dexSonde]();
  return (o.quiRefuse || 'refus') + ' · ' + f;
}
function noteAuditStrat(cle, rs) {
  if (!E.audit || typeof E.audit !== 'object') E.audit = {};
  const a = E.audit[cle] || (E.audit[cle] = { n: 0, s: 0, montes: 0, effondres: 0 });
  a.nStrat = (a.nStrat || 0) + 1; a.strat = (a.strat || 0) + rs;
  const b = case7(cle);
  b.nStrat = (b.nStrat || 0) + 1; b.strat = (b.strat || 0) + rs;
  compte('rejeux');
}

/* ---- LES DEUX CHIFFRES QUI DOIVENT SE RESSEMBLER ----
 * Ce que le compteur dit avoir rejoue, et ce que l'audit en a garde. Ils ont
 * diverge de 30 006 contre 43 sans que rien ne le signale : les mettre l'un a
 * cote de l'autre est ce qui rend l'ecart lisible en un coup d'oeil. */
function rejeuxBilan() {
  const c = E.compteurs || {};
  let garde = 0;
  for (const k in (E.audit || {})) garde += (E.audit[k].nStrat || 0);
  return { rejoues: c.rejeux || 0, gardes: garde, sansJalon: c.rejeuSansJalon || 0,
           aberrantes: c.ombreAberrante || 0 };
}
/* Ce que la page montre de l'audit : par raison, combien ont ete ecartes et ce
   qu'ils ont fait. Trie par ce qui coute le plus cher a se tromper. */
/* Ce que l'audit dit d'une FAMILLE de refus, tous agents confondus, contre
   ce qui est achete — le meme verdict que la page. Sous AUDIT_MIN_OBS, rien. */
function auditDeFamille(fam) {
  const A = E.audit || {};
  let n = 0, montes = 0;
  /* Les sous-lignes d'une famille (« not indexed…: known, 3+ links », les
     tranches de baleine) comptent dans la famille : le decoupage du 27/09
     precise la mesure, il ne doit pas la retirer au verdict de famille. */
  for (const k in A) if (k === fam || k.endsWith(' · ' + fam) || k.indexOf(' · ' + fam + ': ') >= 0) { n += A[k].n || 0; montes += A[k].montes || 0; }
  const ref = A['achete ou retenu'];
  const refP = ref && ref.n >= AUDIT_MIN_OBS ? Math.round(ref.montes / ref.n * 100) : null;
  if (n < AUDIT_MIN_OBS) return { n, refP, verdict: 'unknown' };
  const p = Math.round(montes / n * 100);
  const verdict = refP === null ? (p >= 25 ? 'costs' : 'unknown')
    : p >= refP + 10 ? 'costs' : p <= refP - 15 ? 'protects' : 'same';
  return { n, p, refP, verdict };
}
function auditComplet() {
  const out = [];
  const A7 = audit7();
  for (const cle in (E.audit || {})) {
    const a = E.audit[cle];
    if (!(a.n >= 3)) continue;
    const b = A7[cle] || { n: 0, s: 0, montes: 0, effondres: 0, nStrat: 0, strat: 0, sansLecture: 0 };
    out.push({ cle, n: a.n, moyenne: Math.round(a.s / a.n * 10) / 10,
               montes: a.montes, effondres: a.effondres,
               partMontes: Math.round(a.montes / a.n * 100),
               /* ce que la strategie aurait fait, rejouee sur les jalons */
               nStrat: a.nStrat || 0, strat: a.nStrat ? Math.round(a.strat / a.nStrat * 10) / 10 : null,
               /* les ombres parties sans lecture a 30 min : ce que n ne voit pas */
               sansLecture: a.sansLecture || 0,
               /* la meme ligne sur 7 jours glissants */
               n7: b.n, montes7: b.montes, effondres7: b.effondres,
               partMontes7: b.n ? Math.round(b.montes / b.n * 100) : null,
               moyenne7: b.n ? Math.round(b.s / b.n * 10) / 10 : null,
               nStrat7: b.nStrat, strat7: b.nStrat ? Math.round(b.strat / b.nStrat * 10) / 10 : null,
               sansLecture7: b.sansLecture });
  }
  out.sort((x, y) => y.partMontes - x.partMontes);
  return out;
}
/** Le panneau : les 25 lignes qui montent le plus. L'AFFICHAGE seulement —
 *  aucune decision ne lit cette coupe (voir `auditPourDecider`). */
function auditDesRefus() { return auditComplet().slice(0, 25); }
/** Ce que les decisions lisent : l'audit entier, chaque ligne sur 7 jours
 *  quand elle ET la reference ont chacune `AUDIT7_MIN` cas sur 7 jours, sur le
 *  cumul sinon. `fenetre` dit laquelle ; `seuilsAudit(fenetre)` rend la
 *  reference de la MEME fenetre, pour ne jamais comparer un cumul a 7 jours. */
function auditPourDecider() {
  const tout = auditComplet();
  const ref = tout.find((x) => x.cle === 'achete ou retenu');
  const ref7 = !!(ref && ref.n7 >= AUDIT7_MIN);
  return tout.map((x) => (ref7 && x.n7 >= AUDIT7_MIN)
    ? Object.assign({}, x, { n: x.n7, montes: x.montes7, effondres: x.effondres7, partMontes: x.partMontes7,
                             moyenne: x.moyenne7, nStrat: x.nStrat7, strat: x.strat7, fenetre: '7 days' })
    : Object.assign({}, x, { fenetre: 'cumulative' }));
}


/* ==========================================================================
 * LE PROFIL DANS LE TEMPS : QUAND CE GENRE DE JETON PAIE
 *
 * « L'essentiel, c'est qu'il récolte une masse de données pour comprendre
 *   comment trader correctement et faire de l'argent. »
 *
 * Tout etait juge a UN horizon : vingt minutes, et l'observation etait jetee.
 * On ne pouvait donc jamais repondre a la seule question qui decide du
 * resultat — QUAND vendre. Un jeton a +40 % a la vingtieme minute peut avoir
 * fait +120 % a la huitieme, ou etre en route vers +300 % a la deuxieme heure.
 * Ces trois cas donnaient exactement la meme ligne dans la memoire.
 *
 * Chaque jeton suivi est maintenant releve a CINQ echeances. Le cout est nul :
 * ces prix sont deja lus a chaque tour, on se contentait de les ignorer.
 *
 * ---- CE QUE CA REND POSSIBLE ----
 *
 * Une courbe par TRAIT. Non plus « les jetons a forte liquidite rendent +3 % »,
 * mais « ils font +12 % a cinq minutes, +8 % a quinze, et rendent tout a une
 * heure » — ce qui ne se lit pas du tout pareil, et ne se trade pas pareil.
 *
 * De la sort une duree de tenue par jeton, tiree de ses propres traits, au
 * lieu d'une constante unique pour tout le monde. C'est la premiere fois que
 * « comment trader correctement » devient une question a laquelle la colonie
 * peut repondre par une mesure.
 * ======================================================================== */
const HORIZONS = [5, 15, 30, 60, 120];        /* en minutes */
const HORIZON_REF = 30;                       /* celui qui nourrit la memoire des agents */
const PROFIL_MIN_OBS = 6;                     /* en dessous, une courbe n'est pas une courbe */

function profilCase(trait, valeur, h) {
  if (!E.profils || typeof E.profils !== 'object') E.profils = {};
  const t = E.profils[trait] || (E.profils[trait] = {});
  const v = t[valeur] || (t[valeur] = {});
  return v[h] || (v[h] = { n: 0, s: 0, s2: 0 });
}
function noteProfil(traits, h, r) {
  for (const agent in traits) {
    for (const trait in traits[agent]) {
      const c = profilCase(trait, traits[agent][trait], h);
      c.n++; c.s += r; c.s2 += r * r;
    }
  }
}

/* ---- LA COURBE D'UN TRAIT ----
 * Ce que rend, en moyenne, un jeton portant cette caracteristique, a chaque
 * echeance. Les cases trop peu observees sont ecartees : une moyenne sur deux
 * jetons n'est pas une courbe, c'est deux jetons. */
function courbeDe(trait, valeur) {
  const v = ((E.profils || {})[trait] || {})[valeur];
  if (!v) return null;
  const pts = [];
  for (const h of HORIZONS) {
    const c = v[h];
    if (!c || c.n < PROFIL_MIN_OBS) continue;
    pts.push({ h, n: c.n, moyenne: Math.round(c.s / c.n * 10) / 10, ecart: Math.round(ecartType(c) || 0) });
  }
  return pts.length ? pts : null;
}

/* ---- LA DUREE QUE CE JETON-LA MERITE ----
 * Chaque trait vote pour l'echeance ou IL rend le plus, pondere par ce qu'on
 * en sait. Sans assez d'observations, on ne repond pas : c'est la tenue
 * apprise par le Closer qui reprend la main, comme avant. */
function horizonPour(traits) {
  const votes = {};
  let poids = 0;
  for (const agent in (traits || {})) {
    for (const trait in traits[agent]) {
      const c = courbeDe(trait, traits[agent][trait]);
      if (!c) continue;
      let best = null;
      for (const p of c) if (!best || p.moyenne > best.moyenne) best = p;
      if (!best || best.moyenne <= 0) continue;   /* rien a gagner : ce trait ne vote pas */
      const w = confiance(best.n);
      votes[best.h] = (votes[best.h] || 0) + w;
      poids += w;
    }
  }
  if (poids < 1) return null;
  let gagnant = null;
  for (const h in votes) if (!gagnant || votes[h] > votes[gagnant]) gagnant = h;
  return { min: parseInt(gagnant, 10), poids: Math.round(poids * 10) / 10,
           votes: Object.keys(votes).map((h) => ({ h: parseInt(h, 10), poids: Math.round(votes[h] * 10) / 10 })) };
}

/* ==========================================================================
 * QUEL TRAIT PORTE DE L'INFORMATION
 *
 * Vingt-cinq traits sont releves sur chaque jeton, et jusqu'ici rien ne disait
 * lesquels servaient. Un trait dont toutes les valeurs rendent la meme chose
 * n'apprend rien — il dilue meme les autres, puisque son ajustement s'ajoute
 * au leur.
 *
 * Ce qu'on mesure : l'ECART entre ses valeurs, rapporte au bruit interne de
 * chacune. Si « liq<1k » rend -30 % et « liq>100k » +20 %, avec des ecarts
 * types de 15, le trait separe pour de bon. Si toutes ses valeurs rendent
 * +2 % a 40 pres, il ne separe rien.
 * ======================================================================== */
/* ==========================================================================
 * LE SCAN PUBLIC — CE QUE LA COLONIE A MESURE SUR UN JETON
 *
 * Personne n a besoin d un casino. Tout le monde, avant d acheter, se pose la
 * meme question : « celui-la, c est un piege ? » — et cherche la reponse
 * ailleurs. On peut y repondre mieux que la plupart, parce qu on ne devine
 * pas : on a des dizaines de milliers d observations sur des cases, chacune
 * avec son effectif.
 *
 * ---- CE QUE CE SCAN N EST PAS ----
 *
 * Ce n est pas un avis d achat, et il ne dit jamais « sur » ou « rug ». Il
 * rend des CASES et ce qu elles ont rendu : « deployeur a 4+ lancements :
 * -43,7 % de moyenne sur 642 observations ». Le lecteur conclut. Une case
 * sous le minimum d observations ne sort pas du tout — un chiffre sur six
 * lectures se lirait avec la meme autorite qu un chiffre sur six cents.
 *
 * ---- POURQUOI IL NE PEUT PAS COUTER CHER ----
 *
 * La route est publique et sans cle : elle doit etre incapable de faire
 * saigner les services. Tout passe par les MEMES caches que le tour de la
 * colonie (`CACHE.dex`, `CACHE.goplus`, `CACHE.octets`), donc un jeton deja
 * vu ne coute rien, et un scan ne declenche au pire que les trois appels
 * qu un examen normal aurait faits. Le debit est borne cote serveur.
 * ======================================================================== */

/** Ce que la memoire a retenu d une case, ou `null` si elle n en sait rien. */
function caseApprise(trait, valeur) {
  const c = (((E.profils || {})[trait] || {})[valeur] || {})[HORIZON_REF];
  if (!c || !c.n || c.n < PROFIL_MIN_OBS) return null;
  return { n: Math.round(c.n), moyenne: Math.round(c.s / c.n * 10) / 10 };
}

/**
 * Le scan d un jeton, pour la page publique.
 * Rend `{ jeton, cases, contrat, avertissements, mesureSur }` — jamais un
 * verdict, toujours des mesures avec leur effectif.
 */
async function scanJeton(adr) {
  const addr = String(adr || '').trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(addr)) throw new Error('paste a 0x… token address');

  const t = { addr, sym: '', lu: {}, appels: 0, minutes: null };
  try { await lisPons(); } catch (e) { /* le catalogue peut etre muet : le scan continue */ }
  annotePons(t);
  annotePads(t);

  const d = await lisDex(addr);
  if (!d || !d.vu) throw new Error('not found on Robinhood Chain');
  t.dex = d; t.lu.dex = true;
  t.pool = d.pool; t.prix = d.prix; t.sym = d.sym || '';
  t.mc = d.mc || 0; t.liq = d.liq;
  t.socials = d.socials || 0; t.liens = d.liens || [];
  /* L age : la piscine fait foi quand le catalogue ne dit rien. */
  const nePar = (t.pons && t.pons.gradue) || d.cree || null;
  t.minutes = nePar ? Math.max(0, (Date.now() - nePar) / 60000) : null;

  /* Le contrat : GoPlus s il repond, les octets sinon — exactement la regle
     du tour, sans appel de plus. */
  try { await assure(t, ['goplus', 'octets']); } catch (e) { /* un service muet n arrete pas le scan */ }

  /* Toutes les cases de ce jeton, puis ce que la memoire en sait. */
  const vues = {}, cases = [];
  const parAgent = traitsDe(t);
  for (const agent in parAgent) {
    for (const trait in parAgent[agent]) {
      const val = parAgent[agent][trait];
      if (val === null || val === undefined || vues[trait]) continue;
      vues[trait] = true;
      const m = caseApprise(trait, val);
      if (!m) continue;               /* sous le minimum : on se tait */
      cases.push({ trait, case: String(val), n: m.n, moyenne: m.moyenne });
    }
  }
  /* Les plus tranchees d abord — c est ce qu on vient lire. */
  cases.sort((a, b) => Math.abs(b.moyenne) - Math.abs(a.moyenne));

  /* ---- CE QUI SE DIT SANS MEMOIRE ----
   * Un contrat qui peut frapper des jetons ou geler les transferts n a pas
   * besoin d une moyenne pour etre signale : c est un FAIT, lu sur la chaine
   * ou chez GoPlus, et il vaut pour lui-meme. */
  const o = t.octets || {}, g = t.g || {};
  const faits = [];
  const dit = (c, quoi, source) => { if (c) faits.push({ quoi, source }); };
  dit(o.mint || g.mintable, 'the contract can mint more tokens', o.deGoplus || g.have ? 'GoPlus' : 'bytecode');
  dit(o.pause || g.pausable, 'transfers can be paused', o.deGoplus || g.have ? 'GoPlus' : 'bytecode');
  dit(o.liste || g.liste, 'the contract has a blacklist', o.deGoplus || g.have ? 'GoPlus' : 'bytecode');
  dit(o.frais || g.slipMod, 'fees can be changed after the fact', o.deGoplus || g.have ? 'GoPlus' : 'bytecode');
  dit(g.hpSame, 'this creator already made a honeypot', 'GoPlus');
  dit(g.honeypot, 'GoPlus flags this as a honeypot', 'GoPlus');

  return {
    jeton: { adr: addr, sym: t.sym, nom: d.nom || '', logo: d.logo || null,
             prix: d.prix || null, mc: t.mc || null, liq: t.liq,
             minutes: t.minutes === null ? null : Math.round(t.minutes),
             pools: d.pools || 1, liens: t.liens, pool: t.pool },
    lanceur: t.pons ? { source: 'pons', lancements: t.pons.depGradues || 1,
                        achatInitial: t.pons.initialBuy || 0 }
           : (t.pad ? { source: t.pad.nom || 'launchpad', lancements: t.pad.lances || 1 } : null),
    cases, faits,
    /* Sur quoi tout ca repose : sans ce chiffre, le reste n est qu un avis. */
    mesureSur: { observations: (E.compteurs && E.compteurs.jalons) || 0,
                 tours: E.tours || 0, depuis: E.depuis || null, minObs: PROFIL_MIN_OBS,
                 echeance: HORIZON_REF },
  };
}

function informationDe(trait) {
  const v = (E.profils || {})[trait];
  if (!v) return null;
  const vals = [];
  for (const val in v) {
    const c = v[val][HORIZON_REF];
    if (!c || c.n < PROFIL_MIN_OBS) continue;
    vals.push({ val, n: c.n, moy: c.s / c.n, sd: ecartType(c) || 0 });
  }
  if (vals.length < 2) return null;
  const tot = vals.reduce((a, x) => a + x.n, 0);
  const moyG = vals.reduce((a, x) => a + x.moy * x.n, 0) / tot;
  /* L'ecart entre les valeurs, pondere par leurs effectifs. */
  const entre = Math.sqrt(vals.reduce((a, x) => a + x.n * (x.moy - moyG) * (x.moy - moyG), 0) / tot);
  /* Et le bruit a l'interieur de chacune. */
  const dedans = Math.sqrt(vals.reduce((a, x) => a + x.n * x.sd * x.sd, 0) / tot) || 1;
  const meilleure = vals.slice().sort((a, b) => b.moy - a.moy)[0];
  const pire = vals.slice().sort((a, b) => a.moy - b.moy)[0];
  return {
    trait, obs: tot, valeurs: vals.length,
    /* ---- TOUTE LA COURBE, PAS SEULEMENT SES DEUX BOUTS ----
     * La vue ne rendait que la meilleure et la pire case. « Entre 10k et 30k,
     * c'est la que sont les multiplicateurs » ne se verifie pas avec deux
     * bouts : il faut voir chaque tranche, son effectif et sa moyenne. */
    courbe: vals.slice().sort((a, b) => b.moy - a.moy)
      .map((x) => ({ quoi: x.val, n: Math.round(x.n), moyenne: Math.round(x.moy * 10) / 10,
                     ecart: Math.round(x.sd * 10) / 10 })),
    separation: Math.round(entre / dedans * 100) / 100,
    ecartValeurs: Math.round((meilleure.moy - pire.moy) * 10) / 10,
    meilleure: { quoi: meilleure.val, moyenne: Math.round(meilleure.moy * 10) / 10, n: meilleure.n },
    pire: { quoi: pire.val, moyenne: Math.round(pire.moy * 10) / 10, n: pire.n },
  };
}
function classementDesTraits() {
  const out = [];
  for (const trait in (E.profils || {})) {
    const i = informationDe(trait);
    if (i) out.push(i);
  }
  out.sort((a, b) => b.separation - a.separation);
  return out;
}

/* ==========================================================================
 * L'EPREUVE DE VENTE — LE COBAYE
 *
 * « Il faudrait un bot dans le village avant le gros achat. Il va acheter, il
 *   teste avec un centime un achat et une vente, pour pas se faire
 *   honeypot. »
 *
 * L'idee est la bonne, et c'est exactement ce que font les vrais robots. Mais
 * la colonie ne signe RIEN : un agent qui pretendrait depenser un centime
 * serait la fabrication que tout ce fichier refuse. Un centime qu'on n'a pas
 * depense ne prouve rien.
 *
 * On fait donc la meme chose, en mieux : on SIMULE la vente sur la chaine.
 * `eth_call` execute le contrat exactement comme une vraie transaction —
 * memes regles, meme etat, meme instant — mais sans rien signer, sans rien
 * payer, et sans rien laisser derriere. Verifie sur la chaine 4663 : le noeud
 * l'accepte et rend la reponse du contrat.
 *
 * ---- CE QU'ON SIMULE, PRECISEMENT ----
 *
 * Le premier geste d'une vente : envoyer le jeton vers la piscine. C'est la
 * que la plupart des pieges se referment — un honeypot laisse acheter, puis
 * refuse ce transfert-la, et le detenteur decouvre qu'il ne peut plus sortir.
 *
 * On le tente depuis de VRAIS detenteurs, lus dans les blocs. Le plus gros est
 * ecarte : c'est souvent le deployeur, et c'est souvent le seul a qui le
 * contrat laisse tout faire. Trois cobayes plutot qu'un, parce qu'un piege
 * peut viser une adresse en particulier.
 *
 * ---- ET CE QUE CETTE EPREUVE NE PROUVE PAS ----
 *
 * Elle simule le transfert, pas l'echange complet. Un contrat peut laisser
 * passer le transfert et faire echouer le swap plus loin — une taxe de vente
 * qui ramene la sortie a zero, un controle qui ne se declenche qu'a travers le
 * routeur. « Passe » veut donc dire « le chemin le plus courant n'est pas
 * bloque », pas « on pourra vendre ». C'est ecrit tel quel a l'ecran : une
 * epreuve de securite qu'on croit plus forte qu'elle n'est vaut moins que pas
 * d'epreuve du tout.
 *
 * ---- ELLE PASSE EN DERNIER ----
 *
 * Elle coute un a trois appels et ne sert que sur un jeton qu'on s'apprete a
 * acheter. « Avant le gros achat », donc : apres tous les autres controles.
 * ======================================================================== */
const SEL_TRANSFER = '0xa9059cbb';   /* transfer(address,uint256) */
/* Le vocabulaire d'une revocation, tel que les noeuds le rendent. Court
   expres : ce qui n'est pas la-dedans n'est pas compte contre le jeton. */
/* Le meme vocabulaire que celui qui distingue une reponse d'une panne, plus
   « revert » nu : ici on LIT la reponse, on n'a pas a etre aussi prudent que
   la ou l'on decide si un noeud est tombe. */
const EVM_REFUSE = /execution reverted|revert|invalid opcode|out of gas|stack underflow|always failing/i;

/* ---- A QUI ON ESSAIE D'ENVOYER, ET POURQUOI CE N'ETAIT PAS LA PISCINE ----
 *
 * Releve sur la colonie apres soixante et une heures : 299 epreuves jouees,
 * 251 « la sortie est bloquee », 7 passees. Quatre-vingt-quatre pour cent des
 * jetons qui avaient passe TOUS les autres gardes etaient des pieges — sur
 * une chaine ou l'audit de ces memes refuses rend -3 % de moyenne, cinq
 * montes, six effondres : le comportement d'un jeton ordinaire, pas d'un
 * honeypot, dont le prix ne fait que monter puisque personne ne peut vendre.
 *
 * La cause est dans la forme de `t.pool`. Sur cette chaine, quarante pour
 * cent des piscines sont des pools Uniswap V4, et un pool V4 n'a pas
 * d'adresse : les flux rendent son IDENTIFIANT, trente-deux octets —
 * `0x9abd26d9…6fe60519`, soixante-six caracteres. On le poussait dans le mot
 * `address` du `transfer`, ou il ne tient pas ; le decodeur du contrat refuse
 * un mot dont les douze octets hauts ne sont pas nuls — « execution reverted »
 * — et cette revocation-la etait lue comme la reponse d'un piege. Trois
 * porteurs, trois refus, a chaque fois, pour tout jeton V4 : le veto n'a
 * jamais rien dit du jeton, il disait la longueur d'une chaine de caracteres.
 *
 * Et les 7 « passees » : les pools a adresse. Les 41 « incertaines » : le
 * noeud n'avait pas repondu — et c'est donc SUR CELLES-LA, au hasard des
 * pannes, que la colonie a achete. Elle ne choisissait plus ses achats.
 *
 * ---- LA CIBLE, DANS L'ORDRE ----
 *
 *   1. la piscine, quand c'est une adresse — l'epreuve d'origine, inchangee ;
 *   2. sinon, l'adresse qui FAIT le marche dans les transferts qu'on vient de
 *      lire (voir `lisChaine` : elle echange avec presque tout le monde, dans
 *      les deux sens). Sur un pool V4, c'est le PoolManager, c'est-a-dire
 *      exactement l'endroit ou une vente enverrait le jeton ;
 *   3. sinon, le plus gros porteur : un piege qui gele tous les transferts est
 *      encore attrape, un piege qui ne bloque que la piscine ne l'est pas, et
 *      la reponse porte `via` pour qu'on sache laquelle des trois on a jouee.
 *
 * Ce que ca ne fait pas : deviner. Sans aucune cible, l'epreuve n'est pas
 * jouee, et « pas testable » ne bloque rien — comme avant. */
const ADRESSE = /^0x[0-9a-f]{40}$/i;
function cibleDeVente(t) {
  const pool = String(t.pool || '');
  if (ADRESSE.test(pool)) return { adr: pool, via: 'pool' };
  const ch = t.chaine || {};
  const infra = (ch.infraAdresses || []).filter((a) => ADRESSE.test(a));
  if (infra.length) return { adr: infra[0], via: 'market maker' };
  if (ADRESSE.test(ch.plusGros || '')) return { adr: ch.plusGros, via: 'largest holder' };
  return null;
}

async function simuleTransfert(t) {
  const ch = t.chaine || {};
  const cob = (ch.cobayes || []).slice(0, 3);
  if (!ch.vu || !cob.length || !t.pool)
    return { teste: false, raison: 'no known holder to try the exit with' };
  const cible = cibleDeVente(t);
  if (!cible)
    return { teste: false, raison: 'the pool is a Uniswap V4 id, not an address, and no market maker was seen in the transfers' };
  const data = SEL_TRANSFER + cible.adr.slice(2).toLowerCase().padStart(64, '0')
             + (1).toString(16).padStart(64, '0');
  let refus = 0, vus = 0, dernier = null;
  for (const qui of cob) {
    let r = null;
    try { r = await rpc('eth_call', [{ from: qui, to: t.addr, data }, 'latest']); }
    catch (e) {
      /* ---- DEUX ERREURS QUI N'ONT RIEN A VOIR ----
       * Une revocation EST la reponse du contrat : il a refuse, et c'est
       * exactement ce qu'on cherchait a savoir. Une panne du noeud ne dit
       * rien du tout.
       *
       * On listait d'abord les pannes et on comptait tout le reste comme un
       * refus. C'etait le mauvais sens : la liste des pannes possibles est
       * ouverte — delai depasse, quota, passerelle — et chacune de celles
       * qu'on n'avait pas prevues condamnait un jeton innocent, en le
       * PRESENTANT comme une trouvaille de securite. On reconnait donc
       * maintenant ce qui est reconnaissable : une revocation de la machine
       * virtuelle a un vocabulaire fixe. Tout le reste est une panne, donc
       * une absence de reponse, donc rien. */
      const m = String(e.message || '');
      if (!EVM_REFUSE.test(m)) { dernier = m; continue; }
      vus++; refus++; dernier = m.slice(0, 60);
      continue;
    }
    vus++;
    /* Un `transfer` qui rend `false` refuse sans se plaindre. */
    if (/^0x0*$/.test(String(r || ''))) { refus++; dernier = 'le transfert rend false'; }
    await dors(150);
  }
  if (!vus) return { teste: false, via: cible.via,
                     raison: 'the node did not answer (' + (dernier || '?') + ')' };
  return { teste: true, essais: vus, refus, passe: refus < vus, via: cible.via,
           raison: refus < vus ? null : (dernier || 'every transfer to the ' + cible.via + ' is refused') };
}

/* ---- ET L'ECHANGE ENTIER, PAR LE QUOTEUR DU MIROIR ----
 * « Comment ca se fait qu'il achete, meme le miroir, si c'est un pot de
 *   miel ? »
 * DFC, 8 septembre : « Skipped DFC: selling straight back would return 0 %
 * of the stake — the pool lets you in, not out. » Le miroir a refuse ; le
 * papier avait ouvert. Les deux epreuves ne regardent pas la meme chose : le
 * Cobaye simule le TRANSFERT du jeton vers la piscine (ce qu'un contrat
 * piege refuse), le miroir demande au quoteur ce que rendrait la VENTE
 * immediate de ce qu'il va recevoir (ce qu'une piscine a hook, ou une taxe
 * qui ramene la sortie a zero, refuse). Un piege qui laisse passer le
 * transfert et vide l'echange passait le papier et pas le miroir — et le
 * papier comptait ensuite un « resultat » que personne ne pouvait toucher.
 *
 * Le Cobaye demande donc aussi l'aller-retour, sur une sonde de la taille
 * d'un ordre ordinaire, quand le miroir est la pour le chiffrer. Sous le
 * seuil du miroir, le papier n'ouvre pas, avec la meme phrase. Et sur un
 * pool V4 sans teneur de marche — la ou le transfert n'etait « pas
 * testable » — l'aller-retour, lui, repond : l'epreuve devient jouable la
 * ou elle ne l'etait pas.
 *
 * Ce que ca ne prouve toujours pas : une liste noire qui se referme apres
 * l'achat, une liquidite retiree plus tard. Un devis dit ce que la piscine
 * rendrait MAINTENANT, rien de plus. Le quoteur qui ne repond pas ne
 * condamne personne : le transfert garde alors son verdict, et la raison
 * est ecrite. */
const RETOUR_DELAI_MS = 15000;
/* ==========================================================================
 * L'ALLER-RETOUR A UN PRIX, ET C'EST LUI QUI MANGE LA MARGE
 *
 * Releve du 13 septembre, 123 fermetures reelles jointes a leur vente papier :
 * le miroir vend 19 s (mediane) apres le papier, et ce qu'il recoit est a
 * -0,4 % du devis. Ni le delai ni le glissement n'expliquent donc les -8
 * points d'ecart papier → reel. Ce qui reste, c'est l'entree (corrigee le 12,
 * par le prix paye) et le cout de l'aller-retour lui-meme : frais de la
 * piscine sur les deux jambes, impact d'un ordre sur une piscine mince.
 * Apres la correction de l'entree, l'ecart residuel est de -5 points sur les
 * deux premiers trades — et le papier gagne +1 a +3 % par trade en moyenne.
 * Un aller-retour devise a 10 % avant meme d'entrer ne peut pas etre
 * rentabilise par une strategie qui rend +2 : le refuser ne coute rien qu'on
 * ait jamais gagne. Le seuil de 60 % de retour (`RETOUR_MIN`) attrape les
 * portes fermees, pas les portes cheres. Celui-ci est une REGLE, donc il a
 * sa ligne d'audit : si ce qu'il ecarte monte plus que ce qu'on achete, il
 * coute, et ca se verra. Chaque trade garde l'aller-retour devise a l'achat
 * (papier et reel), decoupe dans les bilans : c'est la mesure qui fixera ce
 * seuil, et pas ce commentaire. */
/* 7 % le 16 septembre. Trois jours de trades avec l'aller-retour note :
 * papier, 4-7 % de cout, 89 trades, +1,6 % ; 7-12 %, 14 trades, -0,3 %. Reel,
 * 7-12 %, 4 fermetures, 4 perdantes, -14,2 % de moyenne. Ce que le devis
 * annonce a 7 % et plus, le portefeuille ne l'a jamais rattrape.
 * ABAISSE a 4 % le 23 septembre 2026. 60 fermetures REELLES decoupees par cout
 * d'aller-retour : <2 %, +5,7 % (n=1) ; 2-4 %, -4,2 % (n=8) ; 4-6 %, -10,5 %
 * (n=6) ; >=6 %, -12,8 % (n=15). La relation est monotone et la theorie la
 * prevoit : le frottement se retranche du rendement. Le point mort reel est
 * vers ~2 %, mais le passer si bas sur n=1 affamerait la colonie ; a 4 % on
 * coupe les deux pires tranches (4-6 % et >=6 %, 21 trades a ~-12 %) en gardant
 * du volume. C'est un plafond qui ne peut que REFUSER des trades pires, jamais
 * en prendre. Le vrai levier reste la SELECTION a l'entree (42 des 60 trades
 * etaient deja perdants) : a mesurer ensuite. Reglable si l'audit dit mieux. */
const ALLER_RETOUR_MAX = Math.max(1, nEnv('ALLER_RETOUR_MAX', 4));
/** Ce que l'aller-retour devise couterait, en points : 100 moins le retour. */
function coutAllerRetour(rt) {
  return (rt && typeof rt.pct === 'number' && isFinite(rt.pct)) ? Math.round((100 - rt.pct) * 10) / 10 : null;
}
/* ---- ET QUAND LE QUOTEUR NE CHIFFRE RIEN, ON GARDE POURQUOI ----
 * Rapport du 27 septembre 2026 : depuis le 23/09, 11 des 21 achats papier
 * n'avaient AUCUN devis d'aller-retour (`allerRetour: null` dans le carnet),
 * et 10 des 11 achats envoyes au miroir sans etre suivis etaient de ceux-la.
 * La raison existait ici, dans `retour.raison`, et elle etait jetee avec le
 * jeton : le carnet ne gardait que le `null`. Trois motifs, parce qu'ils n'ont
 * pas le meme remede :
 *   aucunePlace   le miroir ne trouve aucune place ou acheter (route manquante,
 *                 v4 en WETH par exemple — FILR, AORB, VEZQ, DREC le 26/09)
 *   delai         le quoteur a depasse RETOUR_DELAI_MS (15 s)
 *   pasDeChiffre  il a repondu sans chiffre exploitable
 *   autre         le reste, avec sa phrase entiere
 * Compte a chaque devis (`devisRate_<motif>`, `devisOk`) et a chaque achat
 * papier sans devis (`achatSansDevis_<motif>`). Aucune decision n'en depend :
 * le Cobaye decide exactement comme avant. */
function motifDevisRate(raison) {
  const m = String(raison || '');
  if (/took more than/.test(m)) return 'delai';
  if (/gave no figure/.test(m)) return 'pasDeChiffre';
  if (/no venue answers|no pool against ETH|neither a v2 pair nor a v3 pool|no ETH bridge|, not ETH/.test(m)) return 'aucunePlace';
  return 'autre';
}
async function allerRetourMiroir(t, opts) {
  if (!miroir || typeof miroir.allerRetour !== 'function' || !t.pool || !t.addr) return null;
  /* `sansCompte` : un devis demande pour un TIERS (epreuveDeSortie, l'outil
     can_i_sell) n'entre pas dans les compteurs des devis de la colonie. */
  const hors = !!(opts && opts.sansCompte);
  let minuteur = null;
  const rate = (raison) => {
    const motif = motifDevisRate(raison);
    if (!hors) compte('devisRate_' + motif);
    /* La phrase entiere : c'est elle qui dit QUELLE place manque. Coupee a
       200 caracteres, pas 80 — la raison utile venait souvent apres. */
    return { raison: String(raison).slice(0, 200), motif };
  };
  try {
    const r = await Promise.race([
      miroir.allerRetour(t.addr, t.pool),
      new Promise((_, rej) => { minuteur = setTimeout(() => rej(new Error('the quoter took more than ' + (RETOUR_DELAI_MS / 1000) + ' s')), RETOUR_DELAI_MS); if (minuteur.unref) minuteur.unref(); }),
    ]);
    if (!r || typeof r.pct !== 'number' || !isFinite(r.pct) || typeof r.min !== 'number') return rate('the quoter gave no figure');
    if (!hors) compte('devisOk');
    const a = r.achat && typeof r.achat.ethParJeton === 'number' && isFinite(r.achat.ethParJeton) && r.achat.ethParJeton > 0 ? { ethParJeton: r.achat.ethParJeton } : null;
    return { pct: r.pct, min: r.min, ver: r.ver || null, pool: r.pool || null, sonde: r.sonde || null, achat: a };
  } catch (e) { return rate((e && e.message) || e); }
  finally { if (minuteur) clearTimeout(minuteur); }
}
/* ---- L'EPREUVE DE SORTIE, POUR UN TIERS (outil can_i_sell, 27/09/2026) ----
 * Ce que le Cobaye joue avant chaque achat, sur n'importe quel jeton de
 * Robinhood Chain qu'un agent nous donne : les porteurs lus sur la chaine
 * envoient une unite vers la piscine (eth_call), le quoteur du miroir chiffre
 * l'aller-retour, la part de LP brulee est lue. LECTURE SEULE. Et rien n'entre
 * dans la memoire de la colonie : pas de `noteCoutCase` (l'audit net), pas de
 * compteur de devis, pas de jeton ajoute a `E.connus` — la mesure de la colonie
 * ne doit parler que de ce que la colonie a vu elle-meme. Les caches de
 * lecture (DexScreener, journaux, LP) sont partages : ils ne jugent rien. La
 * sante des services et l'usage des noeuds (`services`, `noeudsHeures`) comptent
 * ces appels : ils mesurent l'infrastructure, pas les jetons. */
async function epreuveDeSortie(addr) {
  const t = await jetonDepuisDex(String(addr).toLowerCase(), 'outil');
  if (!t) return { trouve: false };
  t.chaine = await lisChaine(t.addr, t.minutes, t.pool);
  const transfert = await simuleTransfert(t);
  const retour = await allerRetourMiroir(t, { sansCompte: true });
  const lp = await litLp(t);
  return { trouve: true, jeton: { sym: t.sym, pool: t.pool, minutes: t.minutes, liq: t.liq, mc: t.mc },
           transfert, retour, lp, retourMax: ALLER_RETOUR_MAX };
}
/** Le devis manque-t-il, et pourquoi : `null` quand il y a un chiffre. */
function devisManquant(t) {
  const rt = t && t.epreuve && t.epreuve.retour;
  if (rt && rt.pct !== undefined) return null;
  if (rt && rt.raison) return { motif: rt.motif || motifDevisRate(rt.raison), raison: rt.raison };
  return { motif: 'nonDemande', raison: 'no round-trip quote was asked (no mirror quoter, or no pool)' };
}
const DEVIS_MOTIFS = ['aucunePlace', 'delai', 'pasDeChiffre', 'autre', 'nonDemande'];
/** Les devis de la colonie : combien ont chiffre, combien ont echoue et
 *  pourquoi, et combien d'ACHATS papier sont partis sans chiffre. */
function devisBilan() {
  const c = E.compteurs || {};
  const rates = {}, achats = {};
  for (const m of DEVIS_MOTIFS) {
    if (c['devisRate_' + m]) rates[m] = c['devisRate_' + m];
    if (c['achatSansDevis_' + m]) achats[m] = c['achatSansDevis_' + m];
  }
  return { ok: c.devisOk || 0, rates, achatsSansDevis: achats,
           envoyes: c.miroirEnvoye || 0, envoyesSansDevis: c.miroirEnvoyeSansDevis || 0 };
}
/** Ce que le miroir a fait des achats envoyes — lui seul le sait. `null`
 *  sans miroir, ou avec un miroir qui ne compte pas (un essai). */
function suiviDuMiroir() {
  if (!miroir || typeof miroir.suiviStats !== 'function') return null;
  try { return miroir.suiviStats(); } catch (e) { return null; }
}
/* ---- SANS PLACE OU ACHETER, LE PAPIER N'OUVRE PLUS (27 septembre 2026) ----
 * Carnet du 27/09 (287 trades papier) : 62 sans devis d'aller-retour, +7,0 % de
 * moyenne ; 225 avec devis, +0,9 %. Les meilleurs trades du papier etaient donc
 * ceux qu'aucun ordre reel ne pouvait suivre. Cas du jour, METAHOOD : pool v4
 * contre WETH avec un hook (0x8e60…0a80, avant chaque echange), 2 041 ventes en
 * 24 h — pas un piege — mais la chaine refuse de simuler NOTRE ordre ; le
 * miroir n'a pas suivi (suiviMiroir : 1 envoi, 0 suivi, « aucunePlace »), le
 * papier a ouvert et comptait un resultat que personne ne pouvait toucher.
 * Decision du proprietaire, meme jour : le papier fidele au reel.
 *
 * Ne bloque QUE le motif « aucunePlace » (aucune route, la chaine refuse de
 * simuler) : c'est structurel, le miroir echouera pareil a l'achat. Un delai
 * depasse, un devis sans chiffre, une autre panne ne condamnent personne,
 * comme avant : le transfert decide seul. Sa ligne d'audit est la sienne
 * (« no venue can quote a real order ») : ce qu'elle ecarte montera peut-etre
 * plus que ce qu'on achete — c'est attendu, et ce gain-la n'est pas atteignable.
 * DEVIS_EXIGE=0 rend l'ancien comportement. */
const devisExige = () => process.env.DEVIS_EXIGE !== '0';
async function simuleVente(t) {
  const a = await simuleTransfert(t);
  const rt = await allerRetourMiroir(t);
  if (!rt) return a;
  a.retour = rt;
  if (rt.pct === undefined) {                   /* pas de devis */
    if (devisExige() && rt.motif === 'aucunePlace') {
      a.teste = true; a.essais = a.essais || 0; a.refus = a.refus || 0; a.passe = false; a.sansPlace = true;
      a.raison = 'no venue can quote a real order';
    }
    return a;                                   /* sinon le transfert decide seul */
  }
  noteCoutCase(t, coutAllerRetour(rt));          /* range le coût réel dans la case, pour l'audit net */
  if (!a.teste) { a.teste = true; a.essais = 0; a.refus = 0; a.passe = true; a.raison = null; }
  if (rt.pct < rt.min) { a.passe = false; a.raison = 'selling straight back would return ' + rt.pct + '% of the stake'; }
  else if (coutAllerRetour(rt) > ALLER_RETOUR_MAX) {
    a.passe = false;
    a.raison = 'a round trip would cost ' + coutAllerRetour(rt) + '% in fees and depth';
  }
  return a;
}

function vetoCobaye(t) {
  const e = t.epreuve;
  if (!e || !e.teste) return null;        /* non testable n'est pas coupable */
  if (e.passe) return null;
  const rt = e.retour;
  if (rt && rt.pct !== undefined && rt.pct < rt.min)
    return 'the pool lets you in, not out: selling straight back would return ' + rt.pct + '% of the stake ('
         + rt.min + '% needed, quoted on Uniswap ' + (rt.ver || '?') + ')';
  if (rt && rt.pct !== undefined && coutAllerRetour(rt) > ALLER_RETOUR_MAX)
    return 'round trip too costly: fees and depth would eat ' + coutAllerRetour(rt) + '% of a '
         + (rt.sonde || '?') + ' ETH order (' + ALLER_RETOUR_MAX + '% at most, quoted on Uniswap ' + (rt.ver || '?')
         + ') — more than the edge the paper has ever shown';
  if (e.sansPlace)
    return 'no venue can quote a real order: ' + String((rt && rt.raison) || 'the quoter found no route').slice(0, 160)
         + ' — the mirror could not follow it, so the paper does not open either';
  return 'the exit is blocked: ' + e.refus + '/' + e.essais
       + ' holders cannot send the token to the ' + (e.via || 'pool');
}

/* --------------------------------------------------------- les positions */
const TENUES = [5, 10, 20, 40, 80, 160];
function trancheTenue(min) {
  let b = TENUES[0];
  for (const t of TENUES) if (min >= t) b = t;
  return b + ' min';
}
/* ==========================================================================
 * LE CLOSER N'A JAMAIS ESSAYE DE TENIR PLUS DE VINGT MINUTES
 *
 * Releve du 12 septembre, apres 786 trades. La memoire du Closer, par duree :
 *
 *     20 min    n =   2,2    moyenne  +31,6 %     <- la MEILLEURE
 *     10 min    n = 311,3    moyenne   +5,5 %     <- celle qu'il choisit
 *      5 min    n = 440,3    moyenne   +4,1 %
 *
 * Et `TENUES` en propose six. Quarante, quatre-vingts et cent soixante minutes
 * n'ont JAMAIS ete essayees. Pas une fois en sept cent quatre-vingt-six trades.
 *
 * La cause est dans `tenueApprise` : elle note chaque duree par
 * `confiance(n) x moyenne`. La duree de vingt minutes a la meilleure moyenne de
 * loin, mais deux observations — la confiance l'ecrase. Dix minutes gagne, donc
 * on tient dix minutes, donc c'est la case de dix minutes qui recoit les
 * observations suivantes, donc elle gagne encore. C'est un verrou : la colonie
 * ne peut pas decouvrir qu'une duree plus longue paie, puisqu'elle ne l'essaie
 * jamais.
 *
 * Et l'argent reel le dit dans l'autre sens : sur les fermetures dont on
 * connait la duree, 5-10 min rend -26 % et 10-20 min rend -14,1 % avec 11 % de
 * reussite. Les deux seules durees que la colonie pratique sont les deux seules
 * qu'on ait mesurees, et elles perdent.
 *
 * ---- CE QU'ON CHANGE, ET CE QU'ON NE CHANGE PAS ----
 *
 * Une position sur cinq tient la duree LA MOINS OBSERVEE, au lieu de la
 * mieux notee. Quatre sur cinq continuent exactement comme avant. Le choix se
 * fait sur le compteur d'ouvertures — pas sur un tirage au sort : un banc doit
 * pouvoir le rejouer a l'identique.
 *
 * Ce que l'exploration ne touche PAS : la coupe de la Sentinelle, l'arret
 * suiveur et l'echelle de sortie restent armes a l'identique. Tenir plus
 * longtemps veut dire repousser l'ECHEANCE, pas retirer les garde-fous — une
 * position exploratoire qui s'effondre est coupee comme les autres.
 * ======================================================================== */
/* ---- UNE SUR DIX, LE 16 SEPTEMBRE : L'EXPLORATION A MESURE, ET CA COUTE ----
 * 30 positions exploratoires en quatre jours. Le carnet, par duree tenue :
 * 10-20 min, 130 trades, +2,3 %, +223 $ ; 20-40 min, 6 trades, -4,9 % ;
 * 40-80 min, 7 trades, -31,1 %, -173 $ ; plus de 80 min, 12 trades, -11,1 %,
 * -107 $. Les sorties a l'echeance, relues trente minutes plus tard : dans
 * 41 % des cas on a vendu trop tot, mais tenir aurait rendu -0,2 % contre
 * +1,7 % pris. Tenir plus longtemps ne paie pas sur cette chaine, et
 * l'exploration l'a etabli sur 25 trades ; elle continue, a une position
 * sur dix, pour le jour ou le marche changera. */
const TENUE_EXPLORE = Math.max(0, Math.min(1, nEnv('TENUE_EXPLORE_PART', 0.1)));
/** La duree la moins observee PARMI CELLES PLUS LONGUES que celle qu'on tient.
 *
 *  Plus longues, et c'est le coeur de l'affaire : le defaut mesure n'est pas
 *  « une duree au hasard n'a pas ete essayee », c'est que les LONGUES ne l'ont
 *  jamais ete — 40, 80 et 160 minutes a zero observation, pendant que 5 et 10
 *  en cumulent sept cent cinquante. Explorer vers le bas irait chercher ce
 *  qu'on sait deja, et raccourcirait une position que le Closer voulait tenir.
 *
 *  A egalite d'observations — le cas courant, puisqu'elles sont a zero — on
 *  prend LA PLUS COURTE des inconnues : le cran suivant, pas le saut. */
function tenueAExplorer() {
  const cases = ((E.memoire.closer || {}).tenue) || {};
  const base = (tenueApprise().min) || TENUE_DEFAUT_MIN;
  let moins = null;
  for (const t of TENUES) {
    if (t <= base) continue;                 /* jamais plus court que ce qu'on tient deja */
    const c = cases[t + ' min'];
    const n = (c && c.n) || 0;
    if (!moins || n < moins.n) moins = { min: t, n };
  }
  return moins;
}
/** Est-ce le tour d'explorer ? Une ouverture sur cinq, au compteur — pas au
 *  hasard, pour qu'un banc rejoue la meme suite. */
function cestUnTourDExploration() {
  if (!(TENUE_EXPLORE > 0)) return false;
  const pas = Math.max(2, Math.round(1 / TENUE_EXPLORE));
  return ((E.ouvertures || 0) + 1) % pas === 0;
}
function tenueApprise() {
  const cases = ((E.memoire.closer || {}).tenue) || {};
  let best = null;
  for (const v in cases) {
    const c = cases[v];
    if (c.n < 3) continue;
    const note = confiance(c.n) * (c.s / c.n);
    if (!best || note > best.note) best = { v, note, moy: c.s / c.n, n: c.n };
  }
  if (!best) return { min: TENUE_DEFAUT_MIN, appris: false };
  return { min: parseInt(best.v, 10) || TENUE_DEFAUT_MIN, appris: true,
           moy: Math.round(best.moy * 10) / 10, n: best.n };
}

function compte(k, n) { E.compteurs[k] = (E.compteurs[k] || 0) + (n || 1); }

/* ==========================================================================
 * LE RELEVE DATE
 *
 * « Faudrait retirer ce qui est fait, et être plus précis sur les demandes. »
 *
 * Un compteur additionne depuis le premier jour. « Le budget atteint 262
 * fois » etait exact — et presque toutes ces fois dataient d'AVANT le noeud
 * dedie, qui a double le budget. L'alerte reclamait donc un remede deja pose,
 * et le reclamerait encore dans un mois : un cumul ne sait pas dire si une
 * chose arrive ENCORE.
 *
 * Chaque evenement qui nourrit une alerte est donc aussi DATE ici, avec le
 * peu qu'il faut pour chiffrer un remede (la liquidite d'une position perdue
 * de vue, la raison d'une epreuve sans conclusion). Les alertes ne lisent
 * que la fenetre ou la chose se produit encore — la journee, la semaine — et
 * disparaissent d'elles-memes quand elle cesse. Le compteur reste, pour
 * l'audit : lui compte l'histoire, le releve dit le present.
 * ======================================================================== */
const RELEVE_MAX = 800;
const JOUR_MS = 24 * 3600e3;
function releve(k, extra) {
  if (!Array.isArray(E.releves)) E.releves = [];
  E.releves.push(Object.assign({ k, t: Date.now() }, extra || {}));
  if (E.releves.length > RELEVE_MAX) E.releves.splice(0, E.releves.length - RELEVE_MAX);
}
function recents(k, ms) {
  const depuis = Date.now() - ms;
  return (E.releves || []).filter((x) => x.k === k && x.t >= depuis);
}

/* ==========================================================================
 * ON NE RACHETE PAS UN JETON A UNE FOIS ET DEMIE CE QU'ON L'A DEJA PAYE
 *
 * « Hier tu as fait un trade sur un jeton, a peu pres +40 %, puis tu as
 *   rachete le meme jeton au double du prix. Ce n'est pas logique. »
 *   (proprietaire, 18/10/2026 — NYD : +35,1 %, puis rachat a 1,94 fois le
 *   premier prix d'entree, ferme a -43,1 %.)
 *
 * Mesure du 18/10/2026 sur le carnet papier du releve (300 trades fermes, du
 * 13/09 au 18/10 00:30 UTC), par jeton, rapport = prix d'entree / plus bas
 * prix d'entree anterieur sur le meme jeton :
 *   premieres entrees    n=190  +5,8 % en moyenne, 97/190 gagnants, +1 024 $
 *   toutes les reprises  n=110  +1,0 %, 58/110, +81 $
 *     rapport < 1        n=56   +3,6 %, 33/56, +159 $
 *     1 a 1,5            n=40   -0,4 %, 20/40, -14 $
 *     1,5 a 2            n=9    -5,6 %, 4/9, -48 $
 *     2 et plus          n=5    -4,3 %, 1/5, -17 $
 *   1,5 et plus, ensemble : n=14, -5,1 %, 5/14 gagnants, -65 $ (SUSUTA x1,56
 *   -46,7 %, CUDA x1,57 -37,1 %, NYD x1,94 -43,1 %, SCAN x2,63 et x3,17,
 *   FLYBLOCKS x2,55, HOODCATS x3,17, SEED x2,30, EVRI x1,86).
 * QUATORZE trades : c'est un PETIT echantillon, une indication et pas une
 * preuve. La regle est donc posee a 1,5 et AUDITEE : chaque refus laisse une
 * ombre (refus du Closer, juste avant d'ouvrir), et la ligne « closer ·
 * re-entry far above our earlier entry » se lit contre « achete ou retenu ».
 * Si ce qu'elle refuse monte autant que ce qu'on achete, elle coute : on la
 * relache (COLONIE_RENTREE_MAX), on ne la defend pas.
 *
 * LE MEME PRIX, DE LA MEME SOURCE. `prix0` est en dollars : la relecture de
 * la piscine du jeton juste avant d'acheter (GeckoTerminal,
 * `base_token_price_usd`), ou, sans relecture, le prix du flux. Le garde
 * compare EXACTEMENT cette quantite (`prixDEntree`), prise au meme point du
 * tour, au prix booke a l'ouverture — et non au remplissage du miroir que
 * `entreeReelle` met ensuite dans `prix0` : c'est une autre source, et la
 * memoire de ce garde ne la melange pas. Et seulement sur la MEME piscine :
 * MET cotait 0,000565 et 0,001619 sur deux piscines (187 % d'ecart, 9/09) ;
 * comparer une entree d'une piscine au prix d'une autre fabriquerait un
 * « double » qui n'a jamais eu lieu. Une autre piscine laisse passer, et se
 * compte (`rentreeAutrePiscine`).
 *
 * LA MEMOIRE DURE 14 JOURS, et survit aux redemarrages (`E.entrees`, ecrit
 * avec le reste de l'etat). Sur les 110 reprises du carnet, la plus tardive
 * arrive 4,3 h apres l'entree la plus basse (mediane 1,4 h, p90 2,9 h) :
 * 14 jours ne change donc AUCUN cas mesure, et suit la demande — « si tu l'as
 * deja achete a un prix » n'a pas d'echeance de quelques heures. Au-dela de
 * deux semaines, un jeton de quelques heures d'age a l'achat n'est plus le
 * meme marche. Environ 80 jetons en memoire (190 premieres entrees en 35
 * jours), dix entrees au plus par jeton, l'entree la plus basse toujours
 * gardee.
 *
 * COLONIE_RENTREE_MAX regle le rapport, borne a [1,1 ; 10] ; vide, illisible
 * ou hors bornes, 1,5. A 10, la regle ne refuse en pratique plus rien.
 * ======================================================================== */
const RENTREE_DEFAUT = 1.5;
const RENTREE_BORNES = [1.1, 10];
const RENTREE_GARDE_MS = 14 * JOUR_MS;
const RENTREE_PAR_JETON = 10;
const RENTREE_FAMILLE = 're-entry far above our earlier entry';
function rentreeMax() {
  const brut = process.env.COLONIE_RENTREE_MAX;
  const v = (brut === undefined || String(brut).trim() === '') ? NaN : Number(brut);
  return (isFinite(v) && v >= RENTREE_BORNES[0] && v <= RENTREE_BORNES[1]) ? v : RENTREE_DEFAUT;
}
/* Le prix que `ouvre` bookera : c'est lui, et lui seul, qu'on compare. */
function prixDEntree(t) { return t && t.prixAchat > 0 ? t.prixAchat : (t ? t.prix : 0); }
const piscineDe = (pool) => (pool ? String(pool).toLowerCase() : null);
function entreesDe(adr, now) {
  const M = E.entrees;
  if (!M || typeof M !== 'object' || !adr) return [];
  const r = M[String(adr).toLowerCase()];
  if (!r || !Array.isArray(r.liste)) return [];
  return r.liste.filter((x) => x && x.prix > 0 && isFinite(x.prix) && x.t > 0 && now - x.t < RENTREE_GARDE_MS);
}
/** Appelee par `ouvre` une fois la position poussee : le prix booke, sa piscine, son heure. */
function noteEntreeFaite(t, prix, now) {
  if (!t || !t.addr || !(prix > 0) || !isFinite(prix)) return;
  if (!E.entrees || typeof E.entrees !== 'object') E.entrees = {};
  const adr = String(t.addr).toLowerCase();
  const r = E.entrees[adr] || (E.entrees[adr] = { sym: t.sym || '', liste: [] });
  if (!Array.isArray(r.liste)) r.liste = [];
  r.sym = t.sym || r.sym;
  r.liste.push({ prix, pool: piscineDe(t.pool), t: now || Date.now() });
  /* Dix au plus, dans l'ordre du temps : on lache la plus ancienne qui n'est
     pas la plus basse — c'est la plus basse qui fait le plancher. */
  while (r.liste.length > RENTREE_PAR_JETON) {
    let iMin = 0;
    for (let i = 1; i < r.liste.length; i++) if (r.liste[i].prix < r.liste[iMin].prix) iMin = i;
    r.liste.splice(iMin === 0 ? 1 : 0, 1);
  }
}
/* Au moment d'ecrire l'etat : ce qui a passe 14 jours s'en va. */
function oublieLesVieillesEntrees(now) {
  const M = E.entrees;
  if (!M || typeof M !== 'object') { E.entrees = {}; return; }
  now = now || Date.now();
  for (const adr of Object.keys(M)) {
    const r = M[adr];
    if (!r || !Array.isArray(r.liste)) { delete M[adr]; continue; }
    r.liste = r.liste.filter((x) => x && x.prix > 0 && x.t > 0 && now - x.t < RENTREE_GARDE_MS);
    if (!r.liste.length) delete M[adr];
  }
}
const ilYa = (ms) => ms < 3600e3 ? Math.max(0, Math.round(ms / 60000)) + ' min ago'
  : ms < 2 * JOUR_MS ? Math.round(ms / 3600e3 * 10) / 10 + ' h ago' : Math.round(ms / JOUR_MS * 10) / 10 + ' days ago';
/* ---- UN ETAT D'AVANT LE GARDE ----
 * Il n'a pas de `E.entrees`. Les positions ouvertes portent ce qu'il faut — le
 * prix booke (`prixPapier` si le miroir l'a remplace, `prix0` sinon), la
 * piscine, l'heure — et c'est la que se jouent les reprises (toutes sous
 * 4,3 h, voir plus haut). Le carnet, lui, ne garde pas la piscine : il n'est
 * pas seme, plutot que de comparer sans savoir sur quelle piscine. Une fois. */
function semeLesEntrees() {
  if (E.entreesSemees) return;
  if (!E.entrees || typeof E.entrees !== 'object') E.entrees = {};
  for (const p of (E.positions || [])) {
    if (!p || !p.adr || entreesDe(p.adr, Date.now()).length) continue;
    const prix = p.prixPapier > 0 ? p.prixPapier : p.prix0;
    noteEntreeFaite({ addr: p.adr, sym: p.sym, pool: p.pool }, prix, p.t0 || Date.now());
  }
  E.entreesSemees = true;
}
/** Le garde : la phrase du refus, ou null. Rien d'appele ; seule une autre piscine se compte. */
function vetoRentree(t, now) {
  now = now || Date.now();
  const prix = prixDEntree(t);
  if (!t || !t.addr || !(prix > 0) || !isFinite(prix)) return null;
  const toutes = entreesDe(t.addr, now);
  if (!toutes.length) return null;
  const pool = piscineDe(t.pool);
  const memes = toutes.filter((x) => (x.pool || null) === pool);
  if (!memes.length) { compte('rentreeAutrePiscine'); return null; }
  const bas = memes.reduce((a, b) => (b.prix < a.prix ? b : a));
  const ratio = prix / bas.prix;
  const max = rentreeMax();
  if (!isFinite(ratio) || ratio < max) return null;
  return 're-entry at ' + ratio.toFixed(2) + 'x our lowest earlier entry on this token ($'
       + Number(bas.prix.toPrecision(3)) + ', ' + ilYa(now - bas.t) + '): ' + max + 'x at most — '
       + 'measured 18/10 on 14 re-entries at 1.5x or more: 5 winners, -5.1% on average';
}
/** Ce que la page et le releve montrent : le reglage, les refus, et la ligne contre la reference. */
function rentreeBilan() {
  const c = E.compteurs || {};
  const A = E.audit || {};
  const lig = (cle) => { const a = A[cle];
    return { cle, n: a ? a.n : 0,
      partMontes: a && a.n ? Math.round(a.montes / a.n * 100) : null,
      moyenne: a && a.n ? Math.round(a.s / a.n * 10) / 10 : null,
      nStrat: a ? a.nStrat || 0 : 0, strat: a && a.nStrat ? Math.round(a.strat / a.nStrat * 10) / 10 : null }; };
  const ligne = lig('closer · ' + RENTREE_FAMILLE), reference = lig('achete ou retenu');
  return { max: rentreeMax(), gardeJours: RENTREE_GARDE_MS / JOUR_MS,
    jetons: Object.keys(E.entrees || {}).length,
    vus: c.rentreeVue || 0, refus: c.rentreeRefusee || 0, autrePiscine: c.rentreeAutrePiscine || 0,
    ligne, reference, min: AUDIT_MIN_OBS,
    /* sous AUDIT_MIN_OBS ombres jugees, on ne conclut pas */
    verdict: (ligne.n < AUDIT_MIN_OBS || reference.n < AUDIT_MIN_OBS) ? 'unknown'
      : ligne.partMontes >= reference.partMontes + 10 ? 'costs'
      : ligne.partMontes <= reference.partMontes - 15 ? 'protects' : 'same' };
}

/* ---- DEUX AGENTS OUVRENT ----
 * Le Closer dit oui et tient la duree qu'il a apprise ; le Banquier dit
 * combien, et sa raison part avec la position. Elle voyagera jusqu'a la
 * fermeture : c'est elle qui permettra de savoir quelle methode a paye. */
function ouvre(t) {
  if (E.positions.length >= POSITIONS_MAX) return false;
  if (E.positions.some((p) => p.adr === t.addr)) return false;   /* une seule par jeton */
  const b = miseDe(t.an.score);
  if (!(b.mise > 0)) {
    compte('banquierRefus');
    E.banque.arret = b.raison;
    return false;
  }
  E.banque.arret = null;
  /* ---- LA DUREE VIENT DU JETON, PAS D'UNE CONSTANTE ----
   * Les courbes par trait disent quand ce GENRE de jeton rend le plus. Quand
   * elles ont assez d'observations, elles decident ; sinon la tenue apprise
   * par le Closer reprend la main, comme avant. */
  const horizon = horizonPour(t.an && t.an.traits);
  let tenue = horizon ? { min: horizon.min, appris: true, parProfil: true, poids: horizon.poids }
                      : tenueApprise();
  /* ---- UNE SUR CINQ VA VOIR AILLEURS ----
   * Sans cela, la duree la mieux notee est la seule jamais tenue, donc la seule
   * jamais mesuree — voir `tenueAExplorer`. */
  if (cestUnTourDExploration()) {
    const e = tenueAExplorer();
    if (e && e.min !== tenue.min) {
      tenue = { min: e.min, appris: false, explore: true, vues: Math.round(e.n * 10) / 10 };
      compte('tenueExploree');
    }
  }
  /* Le prix RELU au moment d'acheter, pas celui du flux en debut de tour —
     voir la relecture dans le tour. Et si un miroir achete VRAIMENT dans la
     minute, c'est son prix de remplissage qui remplacera celui-ci : voir
     `entreeReelle`. */
  const prix0 = t.prixAchat > 0 ? t.prixAchat : t.prix;
  E.positions.push({
    sym: t.sym, adr: t.addr, pool: t.pool, prix0: prix0, t0: Date.now(),
    /* Le delai d'abandon compte depuis la DERNIERE fois qu'on a su lire un
       prix, pas depuis l'ouverture : une position tenue trois heures et cotee
       a chaque tour n'a rien d'une position perdue de vue. A l'ouverture on
       vient justement d'en lire un — c'est `prix0`. */
    prixLu: Date.now(),
    mise: b.mise, methode: b.methode, regime: b.regime, raisonMise: b.raison,
    liq0: t.liq || 0, tenueBase: tenue.min,
    prixDevis: t.prixDevis || null,
    tenueExplore: !!tenue.explore,
    tenueRaison: tenue.explore
      ? 'exploring ' + tenue.min + ' min: the least tried duration (' + tenue.vues
        + ' observations) — one position in five goes and looks, or the best-scored duration '
        + 'stays the only one ever measured'
      : tenue.parProfil
      ? 'its trait curves peak at ' + tenue.min + ' min (weight ' + tenue.poids + ')'
      : (tenue.appris ? 'duration learned by the Closer' : 'default duration'),
    /* ---- LA CAPITALISATION D'ACHAT EST CELLE DU PRIX BOOKE ----
     * BANGERCAT, 12 septembre : le papier entre au prix RELU (24 % sous le
     * flux), mais `mcAchat` restait la capitalisation du flux. La page disait
     * alors « +43,5 % · $31k cap now · bought at $29k » — trois chiffres qui
     * ne pouvaient pas etre vrais ensemble, et le proprietaire l'a vu. Par
     * construction `mc / mcAchat` doit valoir `1 + r/100` : la capitalisation
     * d'achat suit donc le prix d'achat, pas celui du flux. */
    mcAchat: Math.round((t.mc || 0) * (t.prix > 0 ? prix0 / t.prix : 1)),
    liens: (t.dex && t.dex.vu) ? (t.dex.liens || []) : null,
    /* L'offre implicite au moment de l'achat : la capitalisation divisee par
       le prix, c'est-a-dire le nombre de jetons. C'est elle qui relie les
       deux chiffres — voir `capDe`. */
    offre0: (t.mc > 0 && t.prix > 0) ? t.mc / t.prix : 0,
    dexVu: !!(t.dex && t.dex.vu),
    /* Le logo est GARDE avec la position, pas relu a l'affichage : elle vit
       des heures apres la lecture qui l'a donne, et le flux des pools ne sert
       que du neuf — le jeton en sort bien avant qu'elle se ferme. */
    logo: t.logo || (t.dex && t.dex.logo) || null,
    traits: t.an.traits, score: t.an.score, mc: t.mc, minutes: Math.round(t.minutes || 0),
    origine: t.origine || 'pools', tenueMin: tenue.min, traj: [],
    /* L'aller-retour devise a l'achat (sonde du Cobaye), en points de cout :
       c'est le frottement que le miroir paiera, et il se relit par trade. */
    allerRetour: coutAllerRetour(t.epreuve && t.epreuve.retour),
    /* Et quand il n'y en a pas, POURQUOI — voir `motifDevisRate`. */
    devisEchec: devisManquant(t),
    /* L'essai des jeunes (27/09) : a relire a part dans le carnet. */
    exploration: t.exploration || null,
  });
  /* Le prix booke ICI, avant tout remplissage du miroir : voir `vetoRentree`. */
  noteEntreeFaite(t, prix0, E.positions[E.positions.length - 1].t0);
  if (t.exploration === 'jeune') { E.jeuneDernier = Date.now(); compte('jeuneAchete'); }
  {
    const dm = devisManquant(t);
    if (dm) compte('achatSansDevis_' + dm.motif);
  }
  E.ouvertures++;
  compte('closer');
  compte('banquier');
  E.flux.unshift({ sym: t.sym, pool: t.pool, tag: 'open',
                   txt: 'OPENED · $' + b.mise.toFixed(2) + ' · ' + b.methode, cls: 'n', t: Date.now() });
  signal({ k: 'achat', sym: t.sym, adr: t.addr, pool: t.pool, prix: t.prix,
           score: t.an.score, mise: b.mise, mc: t.mc || 0,
           /* Les deux chiffres que la regle de frottement compare — voir
              `suitLeMiroir`. Ils voyagent avec le signal parce que c'est lui
              que le miroir suit, et qu'il faut pouvoir les relire ensuite. */
           esperance: esperanceDeLaCase(t),
           allerRetour: coutAllerRetour(t.epreuve && t.epreuve.retour),
           /* Sans devis, le miroir le sait et le COMPTE (`suiviStats`) : un
              achat sans aller-retour chiffre a echappe au plafond de 4 %. */
           devisMotif: (devisManquant(t) || {}).motif || null,
           logo: t.logo || (t.dex && t.dex.logo) || null,
           liens: (t.dex && t.dex.vu) ? (t.dex.liens || []) : null });
  return true;
}

/* ==========================================================================
 * LES SIGNAUX : CE QUE LA COLONIE VIENT DE FAIRE, DIT AILLEURS
 *
 * « Les signaux du bot d'achat et vente doivent s'afficher dans le Telegram
 *   et dans le wallet. On voit les cryptos que la colonie a tradees mais on
 *   n'est pas oblige d'acheter — on voit les signaux et on peut acheter en
 *   direct facilement. »
 *
 * Deux precautions, et elles disent ce que ce fil EST :
 *
 *   — c'est un JOURNAL, pas un conseil. La colonie joue du papier : elle
 *     n'engage pas d'argent et ne peut donc pas se tromper a la place de
 *     quelqu'un. Le mot « signal » laisse croire l'inverse, alors chaque
 *     entree porte ce qu'elle est : ce que la colonie a fait, quand, a quel
 *     prix, avec sa note. Ce que le lecteur en fait le regarde.
 *
 *   — un envoi Telegram qui echoue ne doit RIEN casser. Il est enveloppe et
 *     oublie : la colonie continue de trader si le canal tombe. L'inverse —
 *     un tour interrompu parce qu'un message n'est pas parti — serait laisser
 *     une messagerie decider de la strategie.
 * ======================================================================== */
const SIGNAUX_MAX = 120;
let tg = null;
try { tg = require('./telegram.js'); } catch (e) { tg = null; }

/* ---- ET LE MIROIR, QUAND IL Y EN A UN ----
 *
 * Des joueurs peuvent suivre la colonie avec leur propre argent (voir
 * `miroir.js`). Le branchement se fait ICI, sur le signal, et pas dans `ouvre`
 * et `ferme` : le signal est deja l'endroit ou l'on dit ce que la colonie vient
 * de faire, il couvre TOUTES les fermetures — y compris celles qui n'ont pas
 * de resultat — et un miroir qui suit exactement ce que le canal annonce est un
 * miroir dont on verifie le comportement en lisant le canal.
 *
 * Il est POSE par `server.js`, jamais requis d'ici : la colonie doit pouvoir
 * tourner, et s'essayer, sans qu'un module d'argent reel soit charge.
 *
 * ET IL N'EST JAMAIS ATTENDU. Un miroir lent — une piscine a retrouver, une
 * transaction a miner — ne doit pas retarder d'une seconde le tour de la
 * colonie, et un miroir qui echoue ne doit pas l'interrompre. */
let miroir = null;
function poseMiroir(m) { miroir = m; }

/* ---- LA BANQUE PAPIER LIT LA COLONIE (03/10/2026) ----
 * Diagnostic du 03/10 (relevés du 23/09 au 03/10, carnet de 313 lignes, verifie par une contre-enquete) :
 * la colonie achete 3,7 jetons par jour, et c'est rationnel — son carnet perd 4,3 % net par trade
 * (n=250, t -2,45) et aucune porte appuyee sur assez d'observations n'affame demontrablement. Mais a
 * ce rythme, une question coute un a trois mois : la colonie n'apprend plus de ses propres achats.
 * Le volume vient donc du PAPIER : apres chaque verdict, certains jetons sont proposes a la banque
 * papier (banque_papier.js), qui les chiffre sur les vrais devis du miroir (lecture seule) et les
 * vend a 10/30/60 min. Cinq bras, ceux que le diagnostic designe :
 *   - « colony · bought » : ce que la colonie achete — le temoin ; il dit si le reglement a 30 min de
 *     la banque reproduit la perte connue (sinon aucun autre bras ne se lit) ;
 *   - « colony · young, no public link » : refuse pour l'age (< 4 min) ou « not indexed » (4-10 min),
 *     sonde DexScreener sans lien, et dans les planchers liq / cap. La seule ligne encore au-dessus de
 *     la reference (73 % de montees, n=1 826 ; 33 % en comptant les non-lus) — mesuree sur un prix que
 *     la colonie ne paie pas ; la banque, elle, le paie au devis ;
 *   - « colony · young, 1+ public link » : la population de l'essai « jeune » (papier -10,7 %, n=6 ;
 *     reel -27,2 %, n=5) — la preuve en papier pour la decision du proprietaire ;
 *   - « colony · cap $15-25k » : refuse par le plancher de capitalisation, piscine au plancher
 *     (7 j : 41 % de montees, n7=1 326 ; vie : strat +0,2, n=2 370 — mixte) ;
 *   - « colony · round trip 4-7% » : refuse seulement par le plafond d'aller-retour (carnet -5,9 %
 *     net, n=60 ; reel 4-6 % : -10,5, n=6) — dit si 4 % est le bon plafond.
 * Ce que la banque ne touche JAMAIS : E.positions, E.tresor, E.carnet, la reference et l'audit, le
 * seuil, toursSansAchat, le signal, le miroir, Telegram. Elle n'est pas appelee par `ouvre` ni par
 * `signal` : elle recoit une adresse, et c'est tout. Une banque en panne ne change aucun verdict. */
let banquePapier = null;
function poseBanquePapier(b) { banquePapier = b; }
const BRAS_COLONIE = { achete: 'colony · bought', jeuneSansLien: 'colony · young, no public link', jeuneAvecLien: 'colony · young, 1+ public link',
                       cap: 'colony · cap $15-25k', allerRetour: 'colony · round trip 4-7%' };
/** Le bras de la colonie d'un jeton juge, ou null. */
function brasColonie(t, refus, ouvert) {
  if (ouvert) return BRAS_COLONIE.achete;
  if (!t || !refus) return null;
  const P = planchers();
  const fam = familleRefus(refus);
  const dansLesPlanchers = t.liq >= P.liq && t.mc >= P.mc && t.mc <= P.mcMax;
  const sonde = t.dexSondeAge || t.dexSonde;
  if (sonde && typeof sonde.liens === 'number' && (fam === NON_INDEXE || /too young/.test(fam)) && (t.minutes || 0) < 10 && dansLesPlanchers)
    return sonde.liens >= 1 ? BRAS_COLONIE.jeuneAvecLien : BRAS_COLONIE.jeuneSansLien;
  if (fam === 'cap below the buy floor' && t.mc >= 15000 && t.mc < 25000 && t.liq >= P.liq) return BRAS_COLONIE.cap;
  if (/^round trip too costly/.test(String(refus))) {
    const c = coutAllerRetour(t.epreuve && t.epreuve.retour);
    if (c > 4 && c <= 7) return BRAS_COLONIE.allerRetour;
  }
  return null;
}
function proposeALaBanque(t, refus, ouvert) {
  if (!banquePapier || !t || !t.addr) return;
  try {
    const bras = brasColonie(t, refus, ouvert);
    if (!bras) return;
    banquePapier.propose('robinhood', { addr: t.addr, pool: t.pool || null, dexId: 'colony' }, [], { bras, controle: bras === BRAS_COLONIE.achete });
    compte('banquePropose');
  } catch (e) { compte('banqueErreur'); }
}

/* ---- ET C'EST LE BANQUIER QUI DIMENSIONNE, PAS LE MIROIR ----
 *
 * Le miroir avait sa propre regle — une part fixe du solde — et c'etait une
 * seconde facon de decider combien engager, a cote de celle qui a ete mesuree
 * et apprise. La question posee etait la bonne : « quand quelqu'un depose 0,1
 * ETH, est-ce que le Banquier gere sa bankroll ? » Il ne la gerait pas.
 *
 * Ce qu'on passe au miroir, c'est la FRACTION que le Banquier vient d'engager
 * de sa propre caisse. Elle porte deja tout son travail : la methode apprise,
 * l'echelle par note, le plafond par position, le plafond d'exposition totale,
 * le plancher sous lequel il n'ouvre plus, et le regime. Le miroir n'a plus
 * qu'a l'appliquer a SA caisse — c'est ce que « suivre » veut dire.
 *
 * Le rapport est calcule ICI parce que la tresorerie est ici, et il est borne :
 * un `tresor` a zero, ou une mise plus grande que la caisse, ne doit pas
 * pouvoir se traduire par « engage tout » chez quelqu'un d'autre. */
const MIROIR_PART_MAX = 0.35;

function partDuBanquier(s) {
  const t = Number(E.tresor), m = Number(s && s.mise);
  if (!isFinite(t) || !isFinite(m) || t <= 0 || m <= 0) return null;
  const p = m / t;
  if (!isFinite(p) || p <= 0) return null;
  return Math.min(MIROIR_PART_MAX, p);
}

/* ==========================================================================
 * LE FROTTEMENT SE COMPARE A CE QUE LA CASE RAPPORTE, PAS A UN CHIFFRE ROND
 *
 * Releve du 18 septembre 2026, et c'est l'ecart le plus cher du dossier :
 *
 *     papier   723 trades, tresor 1 000 → 2 532 $
 *     REEL     266 trades, moyenne -3,7 % PAR TRADE, aller-retour 3 a 6 %
 *
 * Le papier gagne et le reel perd, sur les memes jetons. L'ecart n'est donc
 * pas dans le CHOIX des jetons — il est dans ce que l'aller-retour prend au
 * passage. `ALLER_RETOUR_MAX` existait deja, mais c'est un plafond ABSOLU a
 * 7 % : il laisse passer un frottement de 6 % sur une case dont on a mesure
 * qu'elle rapporte +2 %. Cette position-la est perdante AVANT d'etre ouverte,
 * et aucune lecture de jeton ne peut la sauver.
 *
 * La regle est donc relative, et elle n'utilise que des chiffres deja
 * mesures : la case « age × capitalisation » du jeton — le trait croise le
 * mieux observe de la colonie, 35 973 observations — a son esperance a
 * l'echeance de reference ; le Cobaye a devise l'aller-retour sur CE jeton.
 * Si l'esperance de la case est sous le frottement, le miroir n'achete pas.
 *
 * ---- POURQUOI LE PAPIER, LUI, CONTINUE D'ACHETER ----
 *
 * Parce que c'est lui qui MESURE. Couper le papier fermerait la case : plus
 * d'observations, donc plus d'esperance, donc la case resterait a jamais
 * refusee sur la mesure qui l'a fait refuser une fois. Le papier garde la
 * case ouverte et payante en information ; seul l'argent reel s'abstient.
 * C'est la meme separation que l'observation des vieux jetons
 * (`OBS_VIEUX_PAR_TOUR`) : mesurer sans engager.
 *
 * ---- ET SANS MESURE, ON N'INTERDIT RIEN ----
 *
 * Une case sous `PROFIL_MIN_OBS` observations, ou un jeton sans devis
 * d'aller-retour, ne tombe pas sous la regle : un inconnu n'est pas un
 * mauvais signe, c'est un inconnu. Le plafond absolu reste par-dessus.
 * ======================================================================== */
const CASE_ESPERANCE_TRAIT = ['age', 'mc'];

/** L'esperance mesuree de la case de ce jeton, a l'echeance de reference. */
function esperanceDeLaCase(t) {
  if (!t) return null;
  const valeur = litTrait(CASE_ESPERANCE_TRAIT, t);
  const nom = nomTrait(CASE_ESPERANCE_TRAIT);
  const c = (((E.profils || {})[nom] || {})[valeur] || {})[HORIZON_REF];
  if (!c || !c.n || c.n < PROFIL_MIN_OBS) return { valeur, n: (c && c.n) || 0, moyenne: null };
  return { valeur, n: c.n, moyenne: Math.round(c.s / c.n * 10) / 10 };
}

/**
 * Le miroir doit-il s'abstenir ? Rend la phrase du refus, ou null.
 * `esp` est l'esperance de la case, `cout` l'aller-retour devise, en points.
 */
/* ---- LE COÛT D'ALLER-RETOUR MESURÉ, PAR CASE ----
 * Le cobaye devise déjà l'aller-retour réel de chaque candidat (`simuleVente`).
 * On range ce coût dans la case (age×mc) du jeton — une moyenne courante — pour
 * que l'audit se juge NET, comme le réel paie. Rien ici ne décide : c'est de la
 * mesure. La case reste absente tant qu'aucun devis ne l'a remplie, donc l'audit
 * reste brut pour elle jusqu'à ce qu'on ait la donnée — « rendre mesurable
 * d'abord », jamais deviner un chiffre. */
function noteCoutCase(t, cout) {
  if (typeof cout !== 'number' || !isFinite(cout) || cout < 0) return;
  const valeur = litTrait(CASE_ESPERANCE_TRAIT, t);
  if (valeur === null || valeur === undefined) return;
  const C = E.coutCase || (E.coutCase = {});
  const c = C[valeur] || (C[valeur] = { n: 0, s: 0 });
  c.n++; c.s += cout;
}
/* Le coût moyen de la case d'une ombre, ou 0 si on ne l'a pas encore mesuré. */
function coutCelluleDe(o) {
  const v = o && o.caseFrott;
  if (v === null || v === undefined) return 0;
  const c = (E.coutCase || {})[v];
  return (c && c.n >= PROFIL_MIN_OBS) ? c.s / c.n : 0;
}

function frottementRefuse(esp, cout) {
  if (!esp || esp.moyenne === null || typeof cout !== 'number' || !isFinite(cout)) return null;
  if (esp.moyenne > cout) return null;
  return 'cell ' + esp.valeur + ' returns ' + esp.moyenne + '% on average over '
       + esp.n + ' reads at ' + HORIZON_REF + ' min, the round trip costs ' + cout + '%';
}

/* Ce que la regle a retenu : un compteur et les dernieres lignes, pour
   qu'elle soit relisible comme n'importe quelle autre regle du depot. */
const FROTTEMENT_LIGNES = 40;
/* Sa propre cle, et non un champ de `E.reel` : le carnet reel a une forme
   precise, posee ailleurs, et un initialiseur de plus l'aurait un jour
   remise a zero en la croyant absente. */
function noteFrottement(s, esp, cout, raison, suivi) {
  const f = E.frottement || (E.frottement = { n: 0, lignes: [] });
  f.n++;
  f.lignes.unshift({ sym: s.sym, adr: s.adr, case: esp.valeur, esperance: esp.moyenne,
                     obs: esp.n, cout, t: Date.now(), raison, suivi: !!suivi });
  if (f.lignes.length > FROTTEMENT_LIGNES) f.lignes.length = FROTTEMENT_LIGNES;
}
/** Ce que la page montre de la regle : combien d'achats reels elle a retenus. */
function frottementBilan() {
  const f = E.frottement || { n: 0, lignes: [] };
  return { n: f.n || 0, gardees: (f.lignes || []).length, lignes: (f.lignes || []).slice(0, 12),
           bloque: FROTTEMENT_BLOQUE(), suivis: (f.lignes || []).filter((x) => x.suivi).length,
           trait: nomTrait(CASE_ESPERANCE_TRAIT), echeance: HORIZON_REF, minObs: PROFIL_MIN_OBS };
}

/* ---- LE 26 SEPTEMBRE 2026, LE PROPRIETAIRE A TRANCHE : LE MIROIR SUIT TOUT ----
 * « La colonie l'a achete 3 fois, le miroir une fois ; il devrait suivre tous
 * les achats de la colonie. » TELEPAD ce jour-la : un achat suivi (+37,4 %
 * reel), trois retenus par cette regle, dont deux faits a la main.
 * La mesure au moment de trancher (releve du 26 septembre, 11:43 UTC, achats
 * clos depuis la mise en service de la regle le 22 a 23:21) :
 *     retenus en papier seul   n = 11   +2,4 % papier en moyenne, 64 % gagnants
 *     partis en reel           n = 14   +47,1 % en moyenne, 93 % gagnants
 * La regle separait donc bien, mais sur 11 trades — trop peu pour conclure,
 * et les retenus finissent a peu pres a zero apres un aller-retour de 2,5 %,
 * pas en perte nette. Le proprietaire prefere suivre tout.
 * La regle devient un REGLAGE : `MIROIR_FROTTEMENT=1` la rallume. Eteinte,
 * elle continue de NOTER chaque achat qu'elle aurait retenu (`suivi: true`) :
 * ce que ces achats rendent en reel se lira dans le carnet reel, et elle se
 * jugera sur des centaines de trades au lieu de onze. */
const FROTTEMENT_BLOQUE = () => process.env.MIROIR_FROTTEMENT === '1';

/* Ce que le miroir doit faire de ce signal — lance, jamais attendu. */
function suitLeMiroir(s) {
  if (!miroir || !s || !s.adr) return;
  /* ---- LA REGLE DE FROTTEMENT, ICI ET NULLE PART AILLEURS ----
   * Le papier a deja achete quand on arrive ici : c'est exactement ce qu'on
   * veut. Seul l'ordre reel est retenu, et il l'est en le DISANT. */
  if (s.k === 'achat') {
    const raison = frottementRefuse(s.esperance, s.allerRetour);
    if (raison && FROTTEMENT_BLOQUE()) {
      noteFrottement(s, s.esperance, s.allerRetour, raison, false);
      compte('frottementRetenu');
      E.flux.unshift({ sym: s.sym, pool: s.pool, tag: 'skip',
                       txt: 'PAPER ONLY · ' + raison, cls: 'w', t: Date.now() });
      console.log('[ai] miroir retenu sur ' + s.sym + ' : ' + raison);
      return;
    }
    if (raison) {
      /* Suivi quand meme (reglage du proprietaire), et DIT : on sait lequel
         la regle aurait retenu, et son resultat reel la jugera. */
      noteFrottement(s, s.esperance, s.allerRetour, raison, true);
      compte('frottementSuivi');
      E.flux.unshift({ sym: s.sym, pool: s.pool, tag: 'open',
                       txt: 'MIRRORED ANYWAY · ' + raison + ' — the mirror follows every colony buy', cls: 'w', t: Date.now() });
    }
  }
  if (s.k === 'achat') {
    /* Envoye au miroir : compte ici, date pour l'alerte des 24 h. Ce que le
       miroir en a fait, lui seul le sait — voir `suiviStats` dans miroir.js. */
    compte('miroirEnvoye');
    if (s.devisMotif) compte('miroirEnvoyeSansDevis');
  }
  try {
    const p = s.k === 'achat'
              ? miroir.surAchat({ sym: s.sym, adr: s.adr, pool: s.pool,
                                  part: partDuBanquier(s), score: s.score,
                                  sansDevis: !!s.devisMotif, devisMotif: s.devisMotif || null })
            : s.k === 'vente' ? miroir.surVente({ adr: s.adr })
            : s.k === 'tranche' ? miroir.surVente({ adr: s.adr, part: s.part, raison: s.raison })
            : null;
    if (p && p.catch) p.catch((e) => console.warn('[miroir]', e && e.message));
  } catch (e) { console.warn('[miroir]', e && e.message); }
}

/* A la fin de chaque tour, ce que le papier tient et ce qu il a vendu : le
   miroir s y compare et rattrape une vente manquee. Voir `surTour` dans
   miroir.js. Jamais bloquant, jamais jete : une erreur de miroir ne doit pas
   toucher la colonie. */
function rattrapeLeMiroir() {
  if (!miroir || typeof miroir.surTour !== 'function') return;
  try {
    const ventes = {};
    for (const x of (E.signaux || [])) if (x.k === 'vente' && x.adr && !ventes[x.adr]) ventes[x.adr] = x.t;
    const p = miroir.surTour({ ouvertes: E.positions.map((x) => x.adr), ventes });
    if (p && p.catch) p.catch((e) => console.warn('[miroir] rattrapage :', e && e.message));
  } catch (e) { console.warn('[miroir] rattrapage :', e && e.message); }
}
function signal(s) {
  if (!Array.isArray(E.signaux)) E.signaux = [];
  s.t = Date.now();
  E.signaux.unshift(s);
  if (E.signaux.length > SIGNAUX_MAX) E.signaux = E.signaux.slice(0, SIGNAUX_MAX);
  suitLeMiroir(s);
  /* ---- TELEGRAM : LA MEME PASTILLE QUE DANS LE PORTEFEUILLE ----
   * Avec le logo quand on l'a, en texte quand on ne l'a pas — et `notifyPhoto`
   * retombe TOUT SEUL sur le texte si Telegram refuse l'image. C'est ce qui
   * permet de tenter la photo sans risquer le signal : une image morte ne doit
   * jamais faire disparaitre l'annonce qu'elle accompagnait.
   * Sans jamais attendre ni jeter : le canal n'est pas une dependance de la
   * colonie, et un jeton achete pendant que Telegram est en panne reste
   * achete. */
  try {
    if (tg && tg.enabled && tg.enabled()) {
      const txt = texteSignal(s);
      const p = (s.logo && tg.notifyPhoto) ? tg.notifyPhoto(s.logo, txt)
              : (tg.notify ? tg.notify(txt) : null);
      if (p && p.catch) p.catch(() => {});
    }
  } catch (e) { /* le canal n'est pas une dependance de la colonie */ }
}

/* ---- OU MENE LE SIGNAL ----
 * La page d'une PAIRE n'existe que si on connait son pool ; sans lui, un
 * « token not found » au bout d'un lien qu'on a propose soi-meme est pire
 * qu'une absence de lien. La recherche par contrat, elle, existe toujours.
 * On prend donc la paire quand on l'a, la recherche sinon. */
/* ---- ET LE POOL PEUT FAIRE SOIXANTE-SIX CARACTERES ----
 * Sur Robinhood Chain, les paires Uniswap V4 n'ont pas d'adresse : elles ont
 * un identifiant de trente-deux octets, « 0x » plus soixante-quatre chiffres.
 * La borne a soixante caracteres les rejetait TOUTES, et chaque signal partait
 * vers la page de recherche au lieu de la paire — « ca ne redirige pas sur le
 * jeton ». DexScreener lui-meme ecrit ses adresses de page avec cet
 * identifiant (champ `url` de son API) : c'est exactement ce qu'on rebatit. */
const POOL_LIEN = /^0x(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;
function lienDex(s) {
  if (s.pool && POOL_LIEN.test(String(s.pool)))
    return 'https://dexscreener.com/robinhood/' + String(s.pool).toLowerCase();
  if (/^0x[0-9a-fA-F]{40}$/.test(String(s.adr || '')))
    return 'https://dexscreener.com/search?q=' + encodeURIComponent(s.adr);
  return null;
}

/* ---- CE QUI VIENT D'UN JETON NE PART PAS TEL QUEL EN HTML ----
 * Le message est envoye en `parse_mode: HTML`, et son symbole comme son
 * commentaire viennent de metadonnees que n'importe qui peut ecrire. Un jeton
 * nomme « A<B » suffisait a faire refuser le message entier par Telegram —
 * signal perdu, sans une ligne pour le dire — et un nom bien choisi pouvait y
 * poser sa propre balise. Depuis qu'on y met un vrai lien, c'est le lien
 * qu'il pourrait remplacer. */
function echHtml(v) {
  return String(v === null || v === undefined ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/* Le texte est ecrit ICI et pas dans la page : le meme mot doit partir dans
   Telegram et s'afficher dans le portefeuille, sinon deux lecteurs comparent
   deux phrases differentes du meme evenement. */
function texteSignal(s) {
  const d = (x) => (x > 0 ? '+' : '') + (Math.round(x * 10) / 10) + '%';
  const url = lienDex(s);
  /* Le lien porte le symbole du jeton, pas « ici » : on doit savoir ou l'on
     va avant de toucher, surtout depuis un telephone. */
  const vers = url ? '\n<a href="' + echHtml(url) + '">$' + echHtml(s.sym)
                   + ' on DexScreener \u2197</a>' : '';
  if (s.k === 'achat') {
    return '\ud83d\udfe2 SWOGE AI \u00b7 BUY (paper)\n'
      + '$' + echHtml(s.sym) + '\n'
      + 'Score ' + echHtml(s.score) + '/100 \u00b7 stake $' + Number(s.mise).toFixed(2) + '\n'
      + (s.mc ? 'Market cap $' + Math.round(s.mc).toLocaleString('en-US') + '\n' : '')
      + echHtml(s.adr) + '\n'
      + 'The colony trades paper. This is not advice.' + vers;
  }
  const usd = (v) => '$' + Math.round(v).toLocaleString('en-US');
  return '\ud83d\udd34 SWOGE AI \u00b7 SELL (paper)\n'
    + '$' + echHtml(s.sym) + ' \u00b7 ' + (isFinite(s.r) && s.r !== null ? d(s.r) : 'no result') + '\n'
    + (s.comment ? echHtml(s.comment) + '\n' : '')
    /* La capitalisation de la vente et celle de l'achat, et l'age du prix :
       c'est ce qui permet de contredire un « +1 % » depuis DexScreener. */
    + (s.mc ? 'Market cap ' + usd(s.mc) + (s.mcAchat ? ' (bought at ' + usd(s.mcAchat) + ')' : '')
            + (s.mcSource ? ' · the source says ' + usd(s.mcSource) + ' for the same price' : '') + '\n' : '')
    + (s.prixSrc ? 'Price read ' + (s.prixAge === null || s.prixAge === undefined ? 'at an unknown age' : s.prixAge + ' s before the sale')
                   + ' (' + echHtml(s.prixSrc) + ')\n' : '')
    + echHtml(s.adr) + '\n'
    + 'The colony trades paper. This is not advice.' + vers;
}

/* ---- CE QU'UN PRIX ABERRANT A FAIT ----
 * « Il y a un bug, il a surement achete un honeypot, le solde est a 256
 *   millions. »
 * Ce n'etait pas un achat : c'etait une DIVISION. Le rendement se calcule en
 * (prix - prix0) / prix0. Quand un jeton minuscule voit son prix relu par une
 * autre source, avec d'autres decimales ou depuis un pool vide, le rapport
 * part a un million pour cent — et la mise de trente dollars devenait trois
 * cents millions de dollars de papier. Rien de tout ca n'est arrive sur un
 * marche : aucun pool de quatre mille dollars ne paie ca.
 *
 * Au-dela de ces bornes, on ne comptabilise RIEN. On ne borne pas le gain non
 * plus — borner, ce serait choisir un chiffre et le presenter comme un
 * resultat. On rend la mise, on ferme, et on ECRIT que le prix etait
 * inexploitable. Un resultat qu'on ne peut pas reproduire ne vaut rien, et il
 * empoisonne en plus tout ce que les agents apprennent de cette position. */
const REND_MAX = 900;    /* +900 % : un vrai dix-fois, ca existe */
const REND_MIN = -99;    /* -99 % : en dessous, c'est un pool vide, pas un cours */

/* ==========================================================================
 * SORTIR PAR MORCEAUX, ET LAISSER COURIR LE RESTE
 *
 * « Regarde comment fonctionnait ce bot pour les call, il fonctionnait bien. »
 *
 * Ce que ce robot fait et que nous ne faisions pas : il ne sort pas d'un bloc.
 * Il vend un tiers a +15 %, un tiers a +40 %, un cinquieme a +80 %, et garde
 * une part pour le cas ou ca continue. En dessous, un ARRET SUIVEUR : une fois
 * la position montee de 10 %, il ferme des qu'elle redescend de 20 points sous
 * son plus haut — et de 10 points seulement une fois passe +40 %, parce que
 * plus haut on monte, plus la redescente coute.
 *
 * Notre sortie etait tout ou rien : la Sentinelle prenait le gain entier ou
 * ne prenait rien. Sur des jetons dont un sur dix fait le resultat du mois,
 * c'est le pire des deux mondes — on coupe le seul qui payait, ou on rend
 * tout ce qu'il avait donne.
 *
 * Ce qui est comptabilise reste vrai : une vente partielle n'est pas un trade
 * ferme. Elle encaisse sa part, et le rendement dont les agents apprennent a
 * la fin est la MOYENNE PONDEREE de ce qui a ete realise — pas le dernier
 * prix, qui ne porte plus que le reliquat.
 *
 * Un arret de perte n'est PAS repris : le releve de ce robot le donne a 0 %
 * de reussite dans ses propres donnees, et il le laisse eteint par defaut.
 * La coupe de la Sentinelle, elle, reste — elle ne porte pas sur un prix mais
 * sur l'etat de la piscine.
 * ======================================================================== */
function echelle() {
  return {
    actif: process.env.SORTIE_ECHELLE !== '0',
    p1: nEnv('DCA1_PCT', 15), v1: nEnv('DCA1_VEND', 35),
    p2: nEnv('DCA2_PCT', 40), v2: nEnv('DCA2_VEND', 35),
    p3: nEnv('DCA3_PCT', 80), v3: nEnv('DCA3_VEND', 20),
    suivDepart: nEnv('SUIV_DEPART', 10),
    suivEcart: nEnv('SUIV_ECART', 20),
    suivSerre: nEnv('SUIV_SERRE', 10),
    suivSerreA: nEnv('SUIV_SERRE_A', 40),
  };
}

/* Une tranche vendue : elle encaisse sa part et laisse le reste courir. */
function vendUneTranche(p, r, part, quand, pourquoi) {
  const f = Math.min(part, p.reste === undefined ? 1 : p.reste);
  if (!(f > 0.001)) return false;
  const pnl = p.mise * f * r / 100;
  E.tresor += pnl;
  p.reste = (p.reste === undefined ? 1 : p.reste) - f;
  p.rRealise = (p.rRealise || 0) + f * r;
  p.encaisse = (p.encaisse || 0) + pnl;
  E.flux.unshift({ sym: p.sym, pool: p.pool, tag: pnl >= 0 ? 'buy' : 'cut',
    txt: Math.round(f * 100) + '% vendu a ' + (r >= 0 ? '+' : '') + r.toFixed(1) + '%'
       + '  ·  ' + (pnl >= 0 ? '+' : '') + '$' + pnl.toFixed(2) + '  ·  ' + pourquoi,
    cls: pnl >= 0 ? 'up' : 'dn', t: quand, par: 'sentinelle' });
  compte('tranchesVendues');
  E.courbe.push(Math.round(E.tresor * 100) / 100);
  /* ---- ET LE MIROIR VEND LA MEME TRANCHE ----
   * « Le mode miroir vend ses positions comme le mode de présentation ? »
   * Il ne le faisait pas : seule la fermeture entiere emettait un signal, et
   * le miroir gardait 100 % jusqu'au bout quand le papier avait deja encaisse
   * 35 % a +15 %, 35 % a +40 %, 20 % a +80 %. Deux courbes qui ne se
   * ressemblaient pas, pour un ecran qui les presente cote a cote. La
   * tranche part donc au miroir, avec sa part de la position DE DEPART —
   * pas dans les signaux publics, qui n'annoncent que les operations
   * entieres. */
  suitLeMiroir({ k: 'tranche', adr: p.adr, sym: p.sym, part: f, raison: pourquoi });
  return true;
}

/* Les paliers que `r` franchit et que la position n'a pas encore vendus, dans
   l'ordre — sans rien vendre. Sorti de `joueEchelle` le 17/10 pour que la
   lecture de chaine rejoue la meme echelle ; `joueEchelle` est inchange. */
function paliersFranchis(p, r) {
  const E2 = echelle();
  if (!E2.actif) return [];
  const deja = p.paliers || {};
  return [{ k: '1', a: E2.p1, v: E2.v1 }, { k: '2', a: E2.p2, v: E2.v2 }, { k: '3', a: E2.p3, v: E2.v3 }]
    .filter((n) => !deja[n.k] && n.a > 0 && r >= n.a);
}
/* Les paliers atteints ce tour-ci, dans l'ordre. Rend `true` s'il ne reste
   plus rien a tenir. */
function joueEchelle(p, r, quand) {
  const E2 = echelle();
  if (!E2.actif) return false;
  if (p.reste === undefined) p.reste = 1;
  if (!p.paliers) p.paliers = {};
  for (const n of paliersFranchis(p, r)) {
    p.paliers[n.k] = true;
    try { PRIX_CHAINE.palierReel(p, n.k, r, quand); } catch (e) { /* observation seule */ }
    const f = Math.min(n.v / 100, p.reste === undefined ? 1 : p.reste);
    if (vendUneTranche(p, r, n.v / 100, quand, 'palier +' + n.a + '%')) notePalierSuite(p, n, r, f, quand);
  }
  return p.reste <= 0.001;
}

/* ==========================================================================
 * LES PALIERS, JUGES A L'ECHEANCE (21/10/2026)
 *
 * « Vend-on trop tot ? » avait sa reponse pour la Sentinelle (`regleLesSuites`)
 * mais pas pour l'echelle : 35 % a +15 %, 35 % a +40 %, 20 % a +80 % se
 * vendaient sans que personne ne revienne voir. Releve du 21/10 : LOVOT vendu par
 * paliers, +70 % au total, valait +218 % a l'echeance ; LYRO +49 %, valait +127 % ;
 * et « gain pris a +120 % » (n=17) prenait +162 % quand tenir donnait +231 %.
 *
 * Chaque tranche vendue par un palier laisse une suite : a l'echeance de la position
 * (la meme que `noteSuite`), on relit le prix VENDABLE et on note ce que garder CETTE
 * tranche aurait rendu de plus (positif) ou de moins (negatif), en points de la
 * tranche et en points de la position entiere (ponderes par sa part). Par palier :
 * c'est ce qui dira, sur des centaines de tranches, lequel vend trop tot — et s'il
 * faut garder une plus grosse part en course. On ne decide rien avec : on compte.
 * ======================================================================== */
const PALIERS_SUITES_MAX = 120;
function notePalierSuite(p, n, r, f, quand) {
  if (!Array.isArray(E.suitesPaliers)) E.suitesPaliers = [];
  E.suitesPaliers.push({ adr: p.adr, sym: p.sym, prix0: p.prix0, k: n.k, a: n.a, part: Math.round(f * 1000) / 1000,
    rVente: Math.round(r * 100) / 100, t: quand, echeance: p.t0 + (p.tenueMin || TENUE_DEFAUT_MIN) * 60000 });
  if (E.suitesPaliers.length > PALIERS_SUITES_MAX) E.suitesPaliers = E.suitesPaliers.slice(-PALIERS_SUITES_MAX);
}
function regleLesPaliers(marche) {
  if (!Array.isArray(E.suitesPaliers) || !E.suitesPaliers.length) return 0;
  if (!E.verdictsPaliers || typeof E.verdictsPaliers !== 'object') E.verdictsPaliers = {};
  const now = Date.now();
  let n = 0;
  E.suitesPaliers = E.suitesPaliers.filter((s) => {
    const V = E.verdictsPaliers[s.a] || (E.verdictsPaliers[s.a] = { n: 0, sDelta: 0, sPondere: 0, mieuxTenir: 0, oubliees: 0, pire: 0, meilleur: 0 });
    /* Une tranche qu'on n'a jamais pu recoter est COMPTEE : sans elle, on ne jugerait
       que les jetons qui survivent assez pour etre relus. */
    if (now - s.t > SUITE_OUBLI_MS) { V.oubliees++; return false; }
    if (now < s.echeance) return true;
    const brut = marche[s.adr];
    const x = (typeof brut === 'number') ? { prix: brut } : brut;
    if (!x || !(x.prix > 0)) return true;
    const rTenu = rendementVendable((x.prix - s.prix0) / s.prix0 * 100, x.liq);
    if (!isFinite(rTenu) || rTenu > REND_MAX || rTenu < REND_MIN) { V.oubliees++; return false; }
    const delta = rTenu - s.rVente;               /* > 0 : garder cette tranche aurait mieux rendu */
    V.n++; V.sDelta += delta; V.sPondere += delta * s.part;
    if (delta > 0) V.mieuxTenir++;
    if (delta < V.pire) V.pire = Math.round(delta * 10) / 10;
    if (delta > V.meilleur) V.meilleur = Math.round(delta * 10) / 10;
    compte('paliersJuges');
    n++;
    return false;
  });
  return n;
}
/** Par palier : ce que garder la tranche jusqu'a l'echeance aurait change. */
function verdictsDesPaliers() {
  const out = [];
  for (const a in (E.verdictsPaliers || {})) {
    const v = E.verdictsPaliers[a];
    if (!v) continue;
    out.push({ palier: Number(a), n: v.n, oubliees: v.oubliees,
               /* points de la tranche, et points de la position entiere */
               deltaTranche: v.n ? Math.round(v.sDelta / v.n * 10) / 10 : null,
               deltaPosition: v.n ? Math.round(v.sPondere / v.n * 10) / 10 : null,
               partMieuxTenir: v.n ? Math.round(v.mieuxTenir / v.n * 100) : null,
               pire: v.pire, meilleur: v.meilleur, assez: v.n >= AUDIT_MIN_OBS });
  }
  out.sort((x, y) => x.palier - y.palier);
  return out;
}

/* L'arret suiveur : il ne dit pas quand vendre, il dit quand ARRETER DE
   TENIR. C'est la difference entre rendre un gain et le garder. */
function arretSuiveur(p, r) {
  const E2 = echelle();
  if (!E2.actif) return null;
  if (p.hautR === undefined || r > p.hautR) p.hautR = r;
  if (!(p.hautR >= E2.suivDepart)) return null;      /* pas encore arme */
  const ecart = p.hautR >= E2.suivSerreA ? E2.suivSerre : E2.suivEcart;
  if (r > p.hautR - ecart) return null;
  return 'trailing stop: fallen ' + (p.hautR - r).toFixed(1)
       + ' points below its peak (+' + p.hautR.toFixed(1) + '%)';
}

/* « 15.3k », pas « 15311 » : dans un fil, le chiffre rond se lit. */
function dollarsCourts(v) {
  v = Number(v) || 0;
  return v >= 1e6 ? (v / 1e6).toFixed(2) + 'M' : v >= 1000 ? (v / 1000).toFixed(1) + 'k' : String(Math.round(v));
}
/* ==========================================================================
 * LA CAPITALISATION VA AVEC LE PRIX, OU ELLE NE VAUT RIEN
 *
 * « Fais en sorte que l'affichage du market cap soit plus precis ; parfois
 *   ca nous fait vendre a perte, le decalage. »
 *
 * Mesure le 9 septembre sur les jetons du tour. L'OFFRE IMPLICITE — la
 * capitalisation divisee par le prix, c'est-a-dire le nombre de jetons —
 * tombe au meme chiffre chez GeckoTerminal et chez DexScreener cinq fois
 * sur six ; la sixieme s'ecarte de 21 % ($PHUB : 8,29e8 contre 1,00e9).
 * Sur MECHA, les deux sources donnent le meme prix a 0,7 % pres et des
 * capitalisations qui different de 22 %. Sur MET, elles ne parlent meme pas
 * de la meme piscine : 187 % d'ecart sur le prix.
 *
 * Consequence, sous les yeux du lecteur : une position achetee sur le
 * chiffre d'une source et affichee sur celui de l'autre montre un ecart de
 * capitalisation qui n'est PAS un mouvement de prix — alors que le
 * pourcentage ecrit juste a cote, lui, vient du prix. Les deux se
 * contredisent, et c'est le pourcentage qui a raison : c'est lui qui compte
 * l'argent. Un lecteur qui fait confiance a la capitalisation croit gagner
 * quand il perd, et l'inverse.
 *
 * On cesse donc de melanger. La capitalisation ecrite a cote d'un rendement
 * est TOUJOURS celle qui va avec le prix qui a servi a le calculer :
 * l'offre lue a l'achat (`mcAchat / prix0`, un rapport MESURE, pas une
 * invention) multipliee par le prix du moment. Par construction,
 * `mc / mcAchat` vaut exactement `1 + r/100` : le pourcentage se verifie
 * sur les deux chiffres qu'on montre, ce qui n'etait pas le cas.
 *
 * Et quand la source annonce, elle, une autre capitalisation pour ce meme
 * prix, on ne l'efface pas : son chiffre est ecrit a cote avec l'ecart.
 * Soit l'offre a bouge — un mint, un burn —, soit la source se trompe ;
 * dans les deux cas c'est un renseignement sur le jeton, pas un detail de
 * mise en forme. Ce qu'on refuse, c'est de le faire passer pour un
 * mouvement de prix.
 * ======================================================================== */
const CAP_ECART = 0.1;      /* au-dela de dix pour cent, la source est citee */
function offreDe(p) {
  if (p.offre0 > 0) return p.offre0;
  /* Une position ouverte avant ce calcul porte quand meme de quoi le faire. */
  return (p.mcAchat > 0 && p.prix0 > 0) ? p.mcAchat / p.prix0 : 0;
}
function capDe(p, prix) {
  const o = offreDe(p);
  return (o > 0 && prix > 0) ? o * prix : 0;
}
/** Le chiffre de la source, s'il dit autre chose que le prix pour ce meme
 *  instant — sinon rien : repeter le meme nombre n'apprend rien. */
function capQuiDiverge(p, prix, mcSource) {
  const c = capDe(p, prix);
  if (!(c > 0) || !(mcSource > 0)) return null;
  const f = mcSource / c;
  return (f > 1 + CAP_ECART || f < 1 - CAP_ECART) ? { mc: mcSource, part: Math.round(f * 100) } : null;
}

/* La regle qui a ferme, lue dans ce que `regle` et le Veilleur ecrivent : la
   lecture de chaine apparie sa propre premiere fois a celle-la. */
function regleDeSortie(comment) {
  const c = comment || {};
  const raison = String(c.raison || '');
  if (/^trailing stop/.test(raison)) return 'arret suiveur';
  if (/^down \d+% since entry|^the pool went from/.test(raison)) return 'sol coupe';
  if (/^gain taken/.test(raison)) return 'gain pris';
  if (/^last rung/.test(raison)) return 'dernier palier';
  if (c.par === 'closer' && !raison) return 'echeance';
  return 'autre';
}
function ferme(p, prix, quand, comment) {
  let r = (prix - p.prix0) / p.prix0 * 100;
  /* Observation seule : la ligne d'audit de la lecture de chaine. */
  if (isFinite(r)) { try { PRIX_CHAINE.sortieReelle(p, regleDeSortie(comment), r, quand); } catch (e) { /* rien */ } }
  let aberrant = null;
  /* ---- UN DEVIS N'EST PAS UNE LECTURE DE COURS ----
   * `REND_MIN` ecarte les -100 % parce qu'ils viennent presque toujours d'un
   * pool vide relu de travers, pas d'un cours. Presque : quand c'est le QUOTEUR
   * qui repond — « ce que la piscine rend pour ce qu'on lui donne » — le -100 %
   * est mesure, et le rendre a zero est exactement ce qui a fait passer JACOB
   * pour une reussite le 9 septembre. On accepte donc la perte totale quand
   * elle est mesuree, et vers le bas seulement : un devis fantaisiste ne doit
   * pas pouvoir fabriquer un gain. */
  const mesure = !!(comment && comment.mesure);
  if (!isFinite(r) || r > REND_MAX || (r < REND_MIN && !(mesure && r >= -100))) {
    aberrant = (isFinite(r) ? (r > 0 ? '+' : '') + Math.round(r) + '%' : 'non calculable')
             + ' entre ' + p.prix0 + ' et ' + prix;
    r = 0;   /* la mise est rendue : on ne gagne ni ne perd sur une lecture qu'on rejette */
  }
  /* ---- CE QUI RESTE, ET CE QUI A DEJA ETE PRIS ----
   * Le dernier prix ne vaut plus que pour le reliquat. Le rendement dont tout
   * le monde apprend est la moyenne ponderee des tranches realisees : sans
   * cela, une position sortie a +80 % puis fermee a +5 % enseignerait +5 %. */
  const reste = p.reste === undefined ? 1 : p.reste;
  const pnl = p.mise * reste * r / 100;
  E.tresor += pnl;
  E.trades++;
  const rTotal = aberrant ? 0 : (p.rRealise || 0) + reste * r;
  const gainTotal = (p.encaisse || 0) + pnl;
  if (gainTotal > 0) E.gains++;
  if (!aberrant) r = rTotal;
  const mult = 1 + r / 100;
  if (mult > E.meilleur) { E.meilleur = mult; E.meilleurSym = p.sym; }
  /* ---- ET C'EST ICI QUE TOUS APPRENNENT ----
   * Sur le rendement REEL. Une lecon tiree d'un resultat invente serait pire
   * qu'aucune lecon : elle se propagerait a tous les jetons qui partagent le
   * trait. Les specialistes nes hier apprennent au meme titre que les agents
   * du depart — c'est la liste du roster qui decide, pas une liste ecrite en
   * dur quelque part. */
  /* Et personne n'apprend d'une lecture rejetee : une lecon tiree d'un chiffre
     faux se propage a tous les jetons qui partagent le trait. */
  if (!aberrant) for (const k of apprenants()) if (p.traits && p.traits[k]) apprendAgent(k, p.traits[k], r);
  /* Le fond apprend une fois par jeton, pas une fois par agent. */
  if (!aberrant) apprendBase(r);
  /* Ce qu'est devenue cette position, pour la part d'abandons : suivie
     jusqu'au bout, ou perdue de vue. Voir `partAbandons`. */
  noteSuivi(aberrant ? 1 : 0);
  /* Une fermeture sur un vrai resultat, datee avec sa liquidite d'entree :
     c'est ce qui permet de chiffrer ce qu'un plancher plus haut aurait COUTE,
     pas seulement ce qu'il aurait epargne. */
  if (!aberrant) releve('resultat', { sym: p.sym, liq: p.liq0 || 0, r: Math.round(rTotal * 10) / 10 });
  /* Le Closer apprend une DUREE — depuis la trajectoire reelle de la position,
     c'est-a-dire les prix qu'on a vraiment releves pendant qu'elle etait
     ouverte. */
  const vus = {};
  if (aberrant) noteCarnet(p, prix, 0, gainTotal, quand, comment, aberrant);
  if (aberrant) { E.flux.unshift({ sym: p.sym, pool: p.pool, tag: 'cut',
      txt: 'unusable price (' + aberrant + ') · stake returned, nothing counted',
      cls: 'n', t: quand, tenue: quand - p.t0 });
    compte('prixAberrant');
    releve('aberrant', { sym: p.sym, liq: p.liq0 || 0 });
    E.courbe.push(Math.round(E.tresor * 100) / 100);
    /* ---- UNE FERMETURE SANS RESULTAT EST QUAND MEME UNE FERMETURE ----
     * « Dans le wallet il y a pas mal de signaux dont on ne sait pas quand
     *   ils ont ete fermes : "bought 13 hours" et rien d'autre. »
     * Ici comme dans `abandonneLesPerdues`, la position se fermait SANS signal
     * de vente : le portefeuille gardait un « bought » orphelin pour toujours,
     * et rien ne disait que la colonie avait rendu la mise. Le signal part
     * donc, avec un rendement NUL — pas zero, nul : « pas de resultat » est la
     * verite, et zero serait un chiffre invente. */
    signal({ k: 'vente', sym: p.sym, adr: p.adr, pool: p.pool, prix: prix, r: null, gain: 0,
             logo: p.logo || null,
             comment: 'Closed without a result: unusable re-read price (' + aberrant + '), stake returned' });
    noteVendu(p.adr, quand);
    return; }
  for (const pt of (p.traj || [])) {
    const cle = trancheTenue(pt.dt / 60000);
    if (vus[cle]) continue;
    vus[cle] = 1;
    apprendAgent('closer', { tenue: cle }, pt.r);
  }
  const fin = trancheTenue((quand - p.t0) / 60000);
  if (!vus[fin]) apprendAgent('closer', { tenue: fin }, r);
  /* Et le Banquier apprend sa methode, en POURCENTAGE : compter en dollars
     ferait toujours gagner celle qui mise le plus, quel que soit son merite. */
  banquierApprend(p, r);
  noteResultat(r);

  /* ---- LA SENTINELLE APPREND DE SES ALERTES ----
   * Pas du resultat global : de ce que valait CHAQUE etat qu'elle a vu. « Quand
   * j'ai vu la piscine divisee par deux, la position a fini a -40 %, onze
   * fois. » C'est ce qui justifie la coupe, ou la condamne. */
  if (p.vuPar) apprendAgent('sentinelle', p.vuPar, r);
  /* ---- ET LE PROMOTEUR DE SES PROLONGATIONS ----
   * Sur la DIFFERENCE entre ce que la position valait quand il a decide de la
   * garder et ce qu'elle a fini par rendre. Prolonger un gagnant qui redescend
   * est une faute, meme si la position finit positive — et c'est exactement ce
   * qu'un apprentissage sur le resultat final ne verrait jamais. */
  if (p.casProlonge && p.rDecision !== undefined)
    apprendAgent('promoteur', p.casProlonge, r - p.rDecision);

  noteCarnet(p, prix, r, gainTotal, quand, comment, null);
  const par = comment && comment.par;
  const suffixe = (par === 'sentinelle' ? '  ·  cut: ' + comment.raison
                : par === 'owner' ? '  ·  closed by hand'
                : (p.prolonge ? '  ·  extended ' + p.prolonge + '×' : ''))
    /* Ce qui avait deja ete pris en route : sans ca, une position sortie par
       morceaux affiche le seul reliquat et se lit comme une petite affaire. */
    + (reste < 0.999 ? '  ·  ' + Math.round((1 - reste) * 100) + '% already sold on the way' : '');
  /* ---- LA COTE DE LA VENTE, ECRITE ----
   * La capitalisation au moment de vendre, celle de l'achat a cote, et l'age
   * du prix avec sa source. « +1 % » sur un jeton qui a fait +50 % ne se
   * repere que si la vente dit sur quel chiffre elle s'est reglee. */
  const cote = (comment && comment.cote) || null;
  const age = (cote && cote.lu) ? Math.max(0, Math.round((quand - cote.lu) / 1000)) : null;
  /* La capitalisation qui va avec CE prix — celle du pourcentage ecrit juste
     avant. Voir `capDe` : sans offre connue, on retombe sur le chiffre de la
     source, qui est alors le seul qu'on ait. */
  const capVente = capDe(p, prix);
  const mcVu = capVente > 0 ? capVente : (cote ? cote.mc : 0);
  const diverge = cote ? capQuiDiverge(p, prix, cote.mc) : null;
  const coteTxt = cote
    ? '  ·  ' + (mcVu > 0 ? 'mc $' + dollarsCourts(mcVu)
                 + (p.mcAchat > 0 ? ' (bought at $' + dollarsCourts(p.mcAchat) + ')' : '') + ' · ' : '')
      + 'price ' + (age === null ? 'age unknown' : age + ' s old')
      + (cote.src ? ' (' + cote.src + ')' : '')
      + (cote.autrePiscine ? ' · its own pool was no longer listed: price from another pool of the same token' : '')
      + (diverge ? ' · ' + (cote.src || 'the source') + ' says $' + dollarsCourts(diverge.mc)
                 + ' for the same price (' + diverge.part + '% of the supply read at entry)' : '')
    : '';
  E.flux.unshift({ sym: p.sym, pool: p.pool, tag: gainTotal >= 0 ? 'buy' : 'cut',
    txt: (gainTotal >= 0 ? '+' : '') + '$' + gainTotal.toFixed(2) + '  ·  '
       + (r >= 0 ? '+' : '') + r.toFixed(1) + '%' + suffixe + coteTxt,
    cls: gainTotal >= 0 ? 'up' : 'dn', t: quand, tenue: quand - p.t0, par: par || 'closer' });
  if (par === 'sentinelle') compte('sentinelleCoupe');
  /* Le signal de vente porte le rendement REEL de la position entiere, pas
     celui du dernier morceau : quelqu'un qui a suivi l'achat veut savoir ce
     que l'operation a donne, pas ce que valait le reliquat. */
  signal({ k: 'vente', sym: p.sym, adr: p.adr, pool: p.pool, prix: prix,
           r: r, gain: gainTotal, logo: p.logo || null,
           mc: mcVu > 0 ? Math.round(mcVu) : null,
           mcAchat: p.mcAchat > 0 ? Math.round(p.mcAchat) : null,
           /* Le chiffre de la source quand il diverge : jamais a la place, toujours a cote. */
           mcSource: diverge ? Math.round(diverge.mc) : null,
           prixSrc: cote ? cote.src : null, prixAge: age,
           comment: par === 'sentinelle' ? 'Cut: ' + comment.raison
                  : par === 'owner' ? 'Closed by hand'
                  : (p.prolonge ? 'Extended ' + p.prolonge + '×' : 'Duration reached') });
  noteVendu(p.adr, quand);
  E.courbe.push(Math.round(E.tresor * 100) / 100);
}

/* ---- ON NE RACHETE PAS CE QU'ON VIENT DE VENDRE, PAS TOUT DE SUITE ----
 *
 * Releve sur le fil des signaux du serveur, en une heure : QGRID achete,
 * vendu a +19,8 % a l'echeance, RACHETE trois minutes plus tard, vendu a
 * -20,7 %, rachete encore. Trois entrees sur le meme jeton en soixante
 * minutes, et le gain du premier tour rendu au second.
 *
 * Rien ne l'empechait : « une seule position par jeton » ne vaut que tant
 * qu'elle est ouverte, et un jeton qu'on vient de vendre a exactement la
 * tete de ce qu'on achete — il a bouge, il est liquide, il est connu. Mais il
 * a aussi l'age ou le Closer vient de decider de sortir, et le racheter remet
 * le compte a rebours a zero sans rajeunir le jeton.
 *
 * Le repos est un refus du Scout, donc GRATUIT et donc AUDITE : le jeton
 * laisse une ombre comme les autres, et le panneau des refuses dira dans la
 * journee si ce repos coute ou protege. Reglable par l'environnement, a zero
 * il disparait. */
const REACHAT_REPOS_MIN = nEnv('REACHAT_REPOS_MIN', 60);
function noteVendu(adr, quand) {
  if (!adr) return;
  const c = E.connus[adr] || (E.connus[adr] = { sym: '', vu: 0, ne: quand || Date.now() });
  c.vendu = quand || Date.now();
}

/* `marche` porte un prix et, quand on l'a, la liquidite. Un nombre nu est
   accepte : c'est la forme d'avant la Sentinelle, et un etat relu d'hier ne
   doit pas cesser de se regler parce que le format a change. */
/* ---- UNE POSITION QU'ON NE SAIT PAS SUIVRE N'EST PAS UNE POSITION ----
 *
 * Releve sur la colonie apres treize heures : DIX positions ouvertes, toutes
 * a « prix non lu », huit d'entre elles depuis treize heures avec un prix
 * jamais relu une seule fois. Elles ne pouvaient plus se fermer — `regle` rend
 * `true` faute de prix, donc elles attendaient un prix qui n'arriverait
 * jamais. Elles tenaient dix places sur dix, immobilisaient la mise du
 * Banquier, et n'apprenaient rien a personne.
 *
 * Passe ce delai, on les ABANDONNE : la mise est rendue, rien n'est
 * comptabilise, et personne n'apprend — exactement comme pour un prix
 * inexploitable. Inventer un resultat a zero pour cloturer proprement serait
 * pire : ce zero entrerait dans la memoire des agents comme une observation,
 * alors qu'on n'a rien observe du tout.
 *
 * Le delai suit l'intention du trade — quatre fois la duree qu'on comptait
 * tenir — avec un plancher d'une heure, parce qu'en dessous on abandonnerait
 * des jetons que DexScreener n'a simplement pas encore indexes. */
const ABANDON_PLANCHER_MIN = 60;
function abandonDelai(p) {
  return Math.max(ABANDON_PLANCHER_MIN, (p.tenueMin || TENUE_DEFAUT_MIN) * 4) * 60000;
}

/* ---- ET CETTE PASSE-LA NE DEPEND D'AUCUN PRIX ----
 * C'est tout son objet : elle traite les positions dont on n'a JAMAIS pu en
 * lire un. La mettre dans `regle`, qui boucle sur les prix du tour, la rendait
 * muette exactement dans le cas ou elle sert — un tour sans flux (« aucun
 * jeton neuf assez liquide ») s'arrete avant, et les positions perdues de vue
 * l'auraient ete un tour de plus a chaque fois. */
function abandonneLesPerdues() {
  const now = Date.now();
  let n = 0;
  E.positions = E.positions.filter((p) => {
    if (now - (p.prixLu || p.t0) <= abandonDelai(p)) return true;
    E.flux.unshift({ sym: p.sym, pool: p.pool, tag: 'cut',
      txt: 'price never re-read in ' + Math.round((now - p.t0) / 60000)
         + ' min · stake returned, nothing counted',
      cls: 'n', t: now, tenue: now - p.t0, par: 'closer' });
    compte('abandonneeSansPrix');
    releve('abandon', { sym: p.sym, liq: p.liq0 || 0 });
    noteSuivi(1);
    /* Le portefeuille doit savoir que c'est fini : voir la note dans `ferme`
       sur les fermetures sans resultat. */
    signal({ k: 'vente', sym: p.sym, adr: p.adr, pool: p.pool, prix: null, r: null, gain: 0,
             logo: p.logo || null,
             comment: 'Closed without a result: price never re-read in '
                    + Math.round((now - p.t0) / 60000) + ' min, stake returned' });
    noteVendu(p.adr, now);
    n++;
    return false;
  });
  return n;
}

function regle(marche) {
  const now = Date.now();
  let n = 0;
  E.positions = E.positions.filter((p) => {
    const brut = marche[p.adr];
    const x0 = (typeof brut === 'number') ? { prix: brut, liq: 0 } : brut;
    if (!x0 || !(x0.prix > 0)) return true;      /* pas de prix : on attend */
    const x = x0;
    /* D'ou vient ce prix, et de quand : la fermeture l'ecrira. */
    const cote = { mc: x.mc || 0, src: x.src || null, lu: x.lu || null, autrePiscine: !!x.autrePiscine };
    p.prixLu = now;
    const dt = now - p.t0;
    const r = (x.prix - p.prix0) / p.prix0 * 100;
    if (!p.traj) p.traj = [];
    if (p.traj.length < 40) p.traj.push({ dt, r: Math.round(r * 100) / 100 });

    /* ---- LA SENTINELLE, A CHAQUE PASSAGE ----
     * Elle note ce qu'elle voit — c'est de la qu'elle apprendra — et elle coupe
     * sans attendre le compte a rebours si le sol se derobe. */
    p.vuPar = casSentinelle(p, x);
    /* La main du proprietaire : tant qu'elle tient, la coupe, l'arret
       suiveur et le gain pris attendent. L'echelle, elle, continue. */
    const tenu = !!(p.tenuParMain && now < p.tenuParMain.jusqua);
    if (p.tenuParMain && !tenu) delete p.tenuParMain;
    const danger = tenu ? null : dangerSentinelle(p, x);
    /* ---- CHAQUE SORTIE LAISSE UNE SUITE ----
     * Releve du 8 septembre : 23 sorties jugees sur 397 trades. Seul le
     * gain pris etait suivi ; la coupe, l'arret suiveur et le dernier
     * palier — l'immense majorite des sorties — ne l'etaient pas, et rien
     * ne pouvait dire s'ils vendaient bien ou trop tot. On revient voir
     * trente minutes apres chacune. La coupe reste une securite qui ne
     * s'apprend pas ; ce qu'on apprend, c'est ce qu'elle a coute. */
    if (danger) {
      noteSuite(p, x.prix, r, { sortie: 'sol coupe' }, now, now + HORIZON_REF * 60000);
      ferme(p, x.prix, now, { cote, par: 'sentinelle', raison: danger }); n++; return false;
    }

    /* ---- L'ECHELLE DE SORTIE, PUIS L'ARRET SUIVEUR ----
     * D'abord les paliers : ils encaissent une part et laissent le reste
     * courir. Ensuite l'arret suiveur, qui ferme ce qui reste quand le plus
     * haut est rendu. L'ordre compte : un palier atteint puis rendu dans le
     * meme tour doit avoir encaisse sa part avant qu'on ferme.
     *
     * ---- MAIS JAMAIS SUR UN PRIX QU'ON REFUSE ----
     * `ferme` rejette deja les lectures impossibles et rend la mise sans rien
     * compter. L'echelle, elle, encaissait AVANT d'y arriver : un prix a
     * +99 999 999 900 % lui faisait vendre 35 % de la mise a ce taux-la, et la
     * tresorerie passait a vingt-sept milliards. Le meme garde-fou doit donc
     * s'appliquer ici, et il doit etre le MEME — un seuil recopie finirait par
     * diverger de celui de `ferme`. */
    if (!isFinite(r) || r > REND_MAX || r < REND_MIN) {
      ferme(p, x.prix, now, { cote, par: 'closer' });
      n++; return false;
    }
    if (joueEchelle(p, r, now)) {
      noteSuite(p, x.prix, r, { sortie: 'dernier palier' }, now, now + HORIZON_REF * 60000);
      ferme(p, x.prix, now, { cote, par: 'sentinelle', raison: 'last rung reached' });
      n++; return false;
    }
    const suiv = tenu ? null : arretSuiveur(p, r);
    if (suiv) {
      noteSuite(p, x.prix, r, { sortie: 'arret suiveur' }, now, now + HORIZON_REF * 60000);
      ferme(p, x.prix, now, { cote, par: 'sentinelle', raison: suiv });
      compte('arretSuiveur');
      n++; return false;
    }

    /* ---- ET ELLE PEUT AUSSI PRENDRE UN GAIN ----
     * Sans attendre la fin du compte a rebours. Ce qu'elle prend est note, et
     * on reviendra voir a l'echeance ce que garder aurait donne : c'est de
     * cette difference-la qu'elle apprend, pas du gain lui-meme. */
    const casG = tenu ? null : veutPrendre(p, r);
    if (casG) {
      noteSuite(p, x.prix, r, casG, now);
      ferme(p, x.prix, now, { cote, par: 'sentinelle',
        raison: 'gain taken at +' + r.toFixed(1) + '%, before the deadline' });
      compte('gainPris');
      n++;
      return false;
    }

    if (dt < (p.tenueMin || TENUE_DEFAUT_MIN) * 60000) return true;

    /* ---- LE PROMOTEUR, AU MOMENT OU CA DEVAIT FERMER ---- */
    const cas = veutProlonger(p, r);
    if (cas) {
      p.prolonge = (p.prolonge || 0) + 1;
      p.casProlonge = cas;
      if (p.rDecision === undefined) p.rDecision = r;
      p.tenueMin = (p.tenueMin || TENUE_DEFAUT_MIN) + (p.tenueBase || TENUE_DEFAUT_MIN);
      compte('promoteurProlonge');
      E.flux.unshift({ sym: p.sym, pool: p.pool, tag: 'open',
        txt: 'EXTENDED · ' + (r >= 0 ? '+' : '') + r.toFixed(1) + '% · ' + p.prolonge + 'x',
        cls: 'n', t: now, par: 'promoteur' });
      return true;
    }
    /* ---- ET LA SORTIE LA PLUS FREQUENTE DE TOUTES ----
     *
     * Releve du 12 septembre : 545 fermetures par le Closer contre 237 par la
     * Sentinelle, et SOIXANTE-DIX-HUIT sorties jugees en tout. Le commentaire
     * du 8 septembre, vingt lignes plus haut, disait deja : « seul le gain
     * pris etait suivi ; la coupe, l'arret suiveur et le dernier palier ne
     * l'etaient pas ». Trois chemins ont ete corriges ce jour-la. Celui-ci —
     * la fermeture a l'echeance, c'est-a-dire LA PLUS FREQUENTE — a ete
     * oublie, et il est reste aveugle quatre jours de plus.
     *
     * C'est exactement la sortie sur laquelle la question revient : « vingt
     * minutes et on ferme, ce n'est pas trop court ? ». La colonie ne pouvait
     * pas y repondre, parce que c'est la seule sortie dont elle ne regardait
     * jamais la suite. Elle la regarde maintenant, comme les trois autres. */
    noteSuite(p, x.prix, r, { sortie: 'echeance' }, now, now + HORIZON_REF * 60000);
    ferme(p, x.prix, now, { cote, par: 'closer' });
    n++;
    return false;
  });
  return n;
}


/* ==========================================================================
 * LA COLONIE CHANGE DE STRATEGIE QUAND LA SIENNE NE PAIE PAS
 *
 * « S'ils voient qu'il y a trop de positions ouvertes ou trop de trades
 *   acceptés et que c'est pas bénéfique, ils peuvent changer leur stratégie.
 *   Ils sont maîtres du monde pour réussir à faire de l'argent. »
 *
 * Le seuil d'entree etait une constante : cinquante-cinq, pour toujours. Une
 * colonie qui accepte trop et perd n'avait aucun moyen de devenir plus
 * difficile — elle pouvait seulement continuer, en apprenant trait par trait,
 * ce qui est beaucoup trop lent quand le probleme est le seuil lui-meme.
 *
 * Il se deplace donc, sur ce qui a ete mesure, et jamais sur une impression :
 * il faut une douzaine de positions fermees depuis le dernier ajustement. Les
 * bornes existent parce qu'un seuil qui derive sans fin finit soit par tout
 * accepter, soit par ne plus jamais rien acheter — et dans les deux cas on
 * n'apprend plus rien.
 * ======================================================================== */
const SEUIL_MIN = 45, SEUIL_MAX = 85;
const FENETRE = 20;             /* les vingt dernieres positions fermees */
const AVANT_AJUSTEMENT = 12;    /* jamais moins, sinon on regle sur du bruit */

function seuilCourant() {
  const s = E.seuil;
  return (typeof s === 'number' && s >= SEUIL_MIN && s <= SEUIL_MAX) ? s : SEUIL;
}
function noteResultat(r) {
  if (!Array.isArray(E.derniers)) E.derniers = [];
  E.derniers.push(Math.round(r * 10) / 10);
  if (E.derniers.length > 60) E.derniers = E.derniers.slice(-60);
  E.depuisAjustement = (E.depuisAjustement || 0) + 1;
}
/* ==========================================================================
 * LE SEUIL MONTAIT ET NE POUVAIT PLUS REDESCENDRE
 *
 * « Il ne trade quasiment jamais depuis hier. »
 *
 * Le releve du serveur, au moment de la plainte :
 *
 *   seuil d'entree 70 (depart : 55) · 0 position ouverte sur 10 places
 *   vingt dernieres fermees : moyenne +88,5 % · 8 gagnantes sur 20
 *
 * Une strategie qui rend +88,5 % de moyenne s'etait interdit d'acheter. Trois
 * defauts se combinaient, et chacun seul aurait suffi.
 *
 * ---- 1. ON JUGEAIT LE COMPTE DES GAGNANTES, PAS L'ARGENT ----
 *
 * On DURCISSAIT si « moyenne < -1 % OU moins de 35 % de gagnantes », et on
 * n'ouvrait que si « moyenne > +3 % ET plus de 55 % de gagnantes ». Or cette
 * colonie coupe vite ses pertes et laisse courir de rares tres gros gains :
 * +656 %, +495 %, +309 % au milieu de beaucoup de petites pertes. C'est la
 * forme MEME de la strategie, pas un defaut — et le taux de gagnantes la
 * declare mauvaise en permanence. On juge donc sur la moyenne, qui est
 * l'argent. Le taux reste ecrit dans le message : il informe, il ne decide
 * plus.
 *
 * ---- 2. LES DEUX MOITIES N'ETAIENT PAS SYMETRIQUES ----
 *
 * Monter demandait UNE condition sur deux ; descendre en demandait DEUX sur
 * deux. Un seuil construit comme ca monte plus souvent qu'il ne descend, quoi
 * qu'il arrive. A +88,5 % de moyenne et 40 % de gagnantes, la colonie ne
 * pouvait ni durcir ni s'ouvrir : elle restait a 70, definitivement.
 *
 * ---- 3. ET LA REVUE NE TOURNAIT MEME PLUS ----
 *
 * Elle demande douze positions fermees DEPUIS le dernier reglage. Sans achat,
 * pas de fermeture ; sans fermeture, pas de revue ; sans revue, le seuil ne
 * bouge pas. Le verrou se refermait sur lui-meme, et aucune des deux
 * corrections ci-dessus n'aurait pu s'appliquer.
 *
 * D'ou le desserrage, qui passe AVANT la porte des douze fermetures : quand
 * la colonie n'a rien achete depuis longtemps et qu'il lui reste des places,
 * le seuil baisse d'un cran. Il ne peut pas s'emballer — il s'arrete a
 * SEUIL_MIN, et le compteur ne repart qu'apres un nouveau silence aussi long.
 * Une colonie qui ne remplit aucune de ses dix places n'est pas selective,
 * elle est a l'arret ; et a l'arret elle ne recolte aucune mesure, donc elle
 * ne peut plus jamais rien apprendre qui la debloque.
 * ======================================================================== */
const SANS_ACHAT_DESSERRE = 40;   /* ~1 h 40 de silence, a 2,4 min par tour */

/* ---- EST-CE QU'ON LIT, EN CE MOMENT ? ----
 * La part des lectures de chaine qui echouent, sur les noeuds encore en
 * service. C'est le meme calcul que celui de l'alerte — il est ici pour que
 * la STRATEGIE puisse le consulter, et pas seulement l'ecran. */
function partRefus() {
  const l = Object.keys(E.services || {})
    .filter((k) => /^chaine/.test(k) && !noeudMort({ cle: k }))
    .map((k) => E.services[k]);
  const total = l.reduce((a, x) => a + (x.essais || 0), 0);
  if (total < 30) return 0;                       /* trop peu pour conclure */
  const echecs = l.reduce((a, x) => a + ((x.essais || 0) - (x.reussites || 0)), 0);
  return echecs / total;
}
/* Au-dessus, une note basse ne dit plus grand-chose du jeton. */
const REFUS_AVEUGLE = nEnv('REFUS_AVEUGLE_PART', 0.5);

/* ---- LA GRAVITE DU SILENCE SUIT LE RYTHME MESURE (28/09/2026 au soir) ----
 * Releves du 24 au 28/09 (_releves/, compteurs entre instantanes) : 2 a 13 achats
 * par jour, ~2,5 depuis le 27 — le flux a baisse (scoutOk 100 → 65 par heure,
 * oracleOk 1 a 2 par heure), le seuil est a son plancher (45) et les bornes aux
 * leurs. A 2,5 achats par jour, 9,5 h sans achat arrive 37 % du temps (Poisson) :
 * l'alerte « haute » s'allumait sur un creux ordinaire, et une alerte qui s'allume
 * pour rien apprend a ne plus la lire. Le silence est donc juge contre les achats
 * des RYTHME_JOURS derniers jours : haute sous 1 %, moyenne sous 5 %, basse
 * au-dessus. Sous RYTHME_ASSEZ achats, pas de rythme mesure : haute, comme avant.
 * Seule la GRAVITE change : le desserrage (SANS_ACHAT_DESSERRE) et la faim gardent
 * leur compteur de tours, rien d'autre ne lit cette gravite. */
const RYTHME_JOURS = 7, RYTHME_ASSEZ = 10;
function rythmeSilence(heures, maintenant) {
  const t = maintenant || Date.now(), depuis = t - RYTHME_JOURS * 86400e3;
  const n = (E.carnet || []).filter((x) => x && x.t0 >= depuis).length + (E.positions || []).filter((p) => p && p.t0 >= depuis).length;
  if (n < RYTHME_ASSEZ) return { gravite: 'haute', n, parJour: null, p: null,
    phrase: 'Only ' + n + ' buy(s) over the last ' + RYTHME_JOURS + ' days: no measured pace to judge this silence against.' };
  const parJour = n / RYTHME_JOURS, p = Math.exp(-parJour * heures / 24);
  const pct = p >= 0.1 ? Math.round(p * 100) : Math.round(p * 1000) / 10;
  return { gravite: p < 0.01 ? 'haute' : p < 0.05 ? 'moyenne' : 'basse', n, parJour, p,
    phrase: 'At the pace of the last ' + RYTHME_JOURS + ' days (' + n + ' buys, ' + (Math.round(parJour * 10) / 10) + ' a day), a silence this long happens '
      + pct + '% of the time' + (p >= 0.05 ? ': it is ordinary.' : p >= 0.01 ? ': unusual, not alarming yet.' : ': it is NOT ordinary — look at what changed.') };
}

function revoitStrategie() {
  const avant = seuilCourant();

  /* ---- LE VERROU, D'ABORD ---- */
  const sansAchat = E.toursSansAchat || 0;
  const depuisDesserre = sansAchat - (E.desserreDernier || 0);
  if (sansAchat >= SANS_ACHAT_DESSERRE && depuisDesserre >= SANS_ACHAT_DESSERRE
      && E.positions.length < POSITIONS_MAX && avant > SEUIL_MIN) {
    /* Zero position ouverte est un signal plus fort que « il reste des
       places » : la colonie n'est pas en train de completer un portefeuille,
       elle est totalement a l'arret. Le cran est plus large. */
    const cran = E.positions.length === 0 ? 5 : 3;
    const apres = Math.max(SEUIL_MIN, avant - cran);
    E.desserreDernier = sansAchat;
    E.seuil = apres;
    journal('strategie', 'Entry threshold ' + avant + ' → ' + apres + '. Nothing bought for '
      + sansAchat + ' turns with ' + (POSITIONS_MAX - E.positions.length) + ' slots free: '
      + 'stopped, the colony gathers no measurement, so nothing can unblock it.',
      [{ toursSansAchat: sansAchat, places: POSITIONS_MAX - E.positions.length }]);
    return true;
  }

  if ((E.depuisAjustement || 0) < AVANT_AJUSTEMENT) return false;
  const l = (E.derniers || []).slice(-FENETRE);
  if (l.length < AVANT_AJUSTEMENT) return false;
  const moy = l.reduce((a, b) => a + b, 0) / l.length;
  const gagnantes = l.filter((x) => x > 0).length;
  const taux = gagnantes / l.length;
  let apres = avant, pourquoi = null;

  /* Une seule mesure decide, dans les deux sens : ce que les positions ont
     RAPPORTE. Les deux bornes sont volontairement ecartees (-1 % et +3 %) pour
     laisser une zone morte au milieu — sans elle, le seuil oscillerait sur du
     bruit a chaque fermeture. */
  if (moy < -1) {
    /* ---- ON NE MONTE PAS LA BARRE PENDANT QU'ON EST AVEUGLE ----
     * Releve sur la colonie : 85 % des lectures de chaine refusees, GoPlus
     * muet 3 393 fois sur 3 516 — et le seuil monte de 55 a 65 en deux crans,
     * parce que les positions rendaient mal.
     *
     * Elles rendaient mal EN PARTIE pour cette raison-la. Quand les porteurs,
     * la concentration et le contrat reviennent « inconnu », la note tombe
     * sans que le jeton y soit pour quelque chose ; on achete alors les
     * mauvais, et on ferme en perte. Durcir la-dessus, c'est prendre le
     * symptome de sa propre cecite pour un jugement sur le marche — et le
     * graver : plus rien ne passe, donc plus rien ne se ferme, donc la fenetre
     * ne se renouvelle plus et le seuil reste haut.
     *
     * On ne desserre pas pour autant : ce serait acheter plus en y voyant
     * moins. On ne fait rien, et on le DIT, ce qui est la seule facon que
     * quelqu'un aille reparer la lecture plutot que le seuil. */
    const aveugle = partRefus();
    if (aveugle >= REFUS_AVEUGLE) {
      E.depuisAjustement = 0;
      journal('strategie', 'Entry threshold left at ' + avant + '. The last ' + l.length
        + ' positions return ' + moy.toFixed(1) + '% on average, which would normally tighten it '
        + '— but ' + Math.round(aveugle * 100) + '% of chain reads are being refused right now. '
        + 'Those returns are partly the mark of what we could not read, not of the tokens: '
        + 'hardening on them would make the blindness permanent.',
        [{ moyenne: moy.toFixed(1) + '%', refusChaine: Math.round(aveugle * 100) + '%' }]);
      return false;
    }
    apres = Math.min(SEUIL_MAX, avant + 5);
    pourquoi = 'the last ' + l.length + ' positions return ' + moy.toFixed(1)
             + '% on average (' + Math.round(taux * 100) + '% winners): tightening up';
  } else if (moy > 3 && E.positions.length < POSITIONS_MAX) {
    apres = Math.max(SEUIL_MIN, avant - 3);
    pourquoi = 'the last ' + l.length + ' return +' + moy.toFixed(1)
             + '% (' + Math.round(taux * 100) + '% winners) and slots are free: opening up';
  }
  E.depuisAjustement = 0;
  if (apres === avant || !pourquoi) return false;
  E.seuil = apres;
  journal('strategie', 'Entry threshold ' + avant + ' → ' + apres + '. ' + pourquoi,
    [{ fenetre: l.length, moyenne: moy.toFixed(1) + '%', gagnantes: Math.round(taux * 100) + '%',
       positions: E.positions.length }]);
  return true;
}

/* ==========================================================================
 * CE DONT LA COLONIE A BESOIN, EN TOUTES LETTRES
 *
 * « Doit aussi être intelligent et me donner des alertes s'ils ont besoin de
 *   choses supplémentaires pour être plus performants. »
 *
 * Chaque alerte est calculee sur un RELEVE, jamais sur une impression, et
 * porte le chiffre qui la justifie. Une demande sans son chiffre est une
 * demande qu'on ne peut pas refuser intelligemment.
 * ======================================================================== */
function alertes() {
  const out = [];
  const s = (k) => E.services[k] || { essais: 0, reussites: 0 };
  const dis = (gravite, quoi, pourquoi, quoiFaire) => out.push({ gravite, quoi, pourquoi, quoiFaire });

  /* ---- N ACHATS ENVOYES AU MIROIR, M SUIVIS, SUR 24 H ----
   * Rapport du 27 septembre 2026 : du 23/09 17:53 au 26/09 11:43, 12 achats
   * envoyes, 1 suivi (TELEPAD), et personne ne l'a vu pendant trois jours —
   * le chiffre n'existait nulle part. L'alerte se leve des que, sur 24 h, deux
   * achats au moins sont partis et que moins de la moitie ont ete suivis :
   * 1 sur 12 est exactement le cas qu'elle doit montrer, et un seul achat
   * manque sur une journee n'est pas une tendance. Elle dit POURQUOI, par
   * motif, et ne propose de toucher aucun garde-fou : le retour minimum et la
   * garde du gaz restent ce qu'ils sont tant qu'une mesure ne dit pas mieux. */
  {
    const sm = suiviDuMiroir();
    const j = sm && sm.jour;
    if (j && j.envois >= 2 && j.suivis * 2 < j.envois) {
      const noms = { sansPortefeuille: 'no mirror running', dejaTenu: 'already held', solde: 'balance too low',
                     gaz: 'gas above its share of the stake', retourMin: 'selling back would return under the minimum',
                     disjoncteur: 'the daily breaker (24 h loss or buy count) stopped new buys',
                     echecAchat: 'the buy failed', autre: 'other' };
      const raisons = Object.keys(j.raisons).filter((k) => k !== 'suivi')
        .sort((a, b) => j.raisons[b] - j.raisons[a])
        .map((k) => (noms[k] || k) + ' ×' + j.raisons[k]).join(' · ');
      const echecs = Object.keys(j.echecs || {}).map((k) => (k === 'aucunePlace' ? 'no venue found' : k) + ' ×' + j.echecs[k]).join(' · ');
      dis(j.suivis === 0 ? 'haute' : 'moyenne',
        j.envois + ' buys sent to the mirror in 24 h, ' + j.suivis + ' followed',
        'Per wallet, why not: ' + (raisons || 'nothing recorded') + (echecs ? ' (failed buys: ' + echecs + ')' : '') + '. '
        + j.sansDevis + ' of the ' + j.envois + ' had no round-trip quote from the colony'
        + (j.sansDevisSuivis ? ', and ' + j.sansDevisSuivis + ' of those were followed anyway — bought without the 4% round-trip check' : '')
        + '. The paper result of a buy the mirror did not follow is money nobody made.',
        'Read the reasons before changing anything: a missing route (no venue found) is a mirror repair, a low '
        + 'balance is a top-up, and neither the minimum return nor the gas guard should be loosened to make '
        + 'this number go up.');
    }
  }

  /* ==========================================================================
   * QUEL NOEUD REFUSE, ET POURQUOI
   *
   * Cette alerte additionnait les echecs des trois noeuds et devinait ensuite
   * la cause — « si les refus persistent malgre la cle, c'est le forfait ». Or
   * un refus sur le noeud A et un refus sur le noeud B n'ont ni la meme cause
   * ni le meme remede, et un total de 36 % ne dit rien de ce qu'il faut faire.
   *
   * Un cas en particulier se cachait derriere ce total : quand le noeud a cle
   * echoue A CHAQUE FOIS, chaque lecture le paie puis retombe sur les noeuds
   * publics. Le total affiche alors un tiers de refus — exactement ce qu'on
   * verrait avec un forfait atteint — alors que la cle ne fonctionne pas du
   * tout, et que le message envoie chercher au mauvais endroit.
   *
   * On regarde donc chaque noeud separement, et on reprend la raison que le
   * service a donnee. « Your token is invalid or expired » et un refus pour
   * saturation ne se soignent pas pareil.
   * ======================================================================== */
  /* ---- LES NOEUDS EN SERVICE, SUR UNE FENETRE DATEE (27 septembre 2026) ----
   * Deux corrections, mesurees le 26/09 : (1) le noeud a cle `chaineCle`
   * restait compte a 9/9 refus figes alors que sa cle n'est plus posee — on ne
   * compte que les noeuds que `noeuds()` appelle encore ; (2) le total
   * additionnait des compteurs d'ages differents (~1 h 30 pour Alchemy, plus
   * de 3 jours pour l'officiel), d'ou 42 % puis 53 % en seize minutes sans
   * rien de reel. On lit donc les `NOEUDS_FENETRE_H` dernieres heures, datees
   * (`noeudsSurFenetre`), les memes pour tous. Sous 30 appels dates — un etat
   * relu d'avant ce changement — on garde les compteurs du service. */
  const configures = new Set(noeuds().map((n) => n.cle));
  const fen = noeudsSurFenetre(NOEUDS_FENETRE_H);
  const totalDate = Object.keys(fen).filter((k) => configures.has(k)).reduce((a, k) => a + fen[k].essais, 0);
  const date = totalDate > 30;
  const sd = (k) => {
    if (!date) return s(k);
    const f = fen[k] || { essais: 0, reussites: 0 };
    return { essais: f.essais, reussites: f.reussites, dernierEchec: s(k).dernierEchec };
  };
  const noeudsVus = [
    { cle: 'chaineCle', nom: 'the keyed node (dRPC)', s: sd('chaineCle') },
    { cle: 'chaine', nom: 'the official node', s: sd('chaine') },
    { cle: 'chaine2', nom: 'the ' + SECOURS_NOM, s: sd('chaine2') },
  ].filter((x) => x.s.essais > 0 && (!date || configures.has(x.cle)));

  /* ---- CE QUI EST ENCORE APPELE, ET CE QUI NE L'EST PLUS ----
   *
   * Un noeud sorti de la rotation garde ses chiffres tels quels : plus
   * personne ne l'appelle, donc plus rien ne s'ajoute et sa proportion reste
   * figee a 100 % pour toujours. L'alerte annoncait ainsi « les noeuds
   * refusent 81 % des lectures » alors que 77 % de ce total etait l'histoire
   * gelee de deux services deja mis de cote — et que les lectures reellement
   * tentees passaient a 83 %.
   *
   * Un chiffre exact peut mentir sur ce qu'il faut faire. On separe donc, et
   * le pourcentage annonce est celui des noeuds encore en service : c'est le
   * seul qui reponde a « est-ce que mes lectures aboutissent en ce moment ». */
  const enService = noeudsVus.filter((x) => !noeudMort({ cle: x.cle }));
  const misDeCote = noeudsVus.filter((x) => noeudMort({ cle: x.cle }));
  const compte = enService.length ? enService : noeudsVus;
  const echecs = compte.reduce((a, x) => a + (x.s.essais - x.s.reussites), 0);
  const total = compte.reduce((a, x) => a + x.s.essais, 0);
  if (total > 30 && echecs / total > 0.25) {
    const ligne = (x) => {
      const e = x.s.essais - x.s.reussites;
      return x.nom + ': ' + e + '/' + x.s.essais + ' refused'
        + (e ? ' (' + Math.round(e / x.s.essais * 100) + '%, last: ' + (x.s.dernierEchec || '?') + ')' : '');
    };
    let detail = compte.map(ligne).join(' · ');
    if (misDeCote.length) {
      detail += ' — out of rotation, no longer called: ' + misDeCote.map(ligne).join(' · ')
        + ' (frozen figures: these refusals date from before it was set aside, they no longer '
        + 'happen, and an hourly check watches for it coming back)';
    }

    const kc = s('chaineCle');
    let remede;
    if (process.env.DRPC_API_KEY && kc.essais > 5 && kc.reussites === 0) {
      /* Le cas qui se cachait derriere le total. */
      /* ---- ET CE QUE LE CODE A DEJA FAIT SE DIT ----
       * Sans cette phrase, l'alerte envoyait verifier une cle sur drpc.org
       * pour un noeud que la colonie avait deja mis de cote, methode par
       * methode. Une alerte qui ne dit pas ce qui est deja regle fait refaire
       * le travail — ou pire, fait changer une cle qui n'y est pour rien. */
      const mus = Object.keys((noeuds()[0] && noeuds()[0].sansMethode) || {});
      const pub = s('chaine2');
      /* ---- LA CLE OU LE SERVICE ? LE NOEUD PUBLIC TRANCHE ----
       * On envoyait verifier la cle sur drpc.org. Mais dRPC a AUSSI un noeud
       * public, sans cle, dans cette meme liste : s'il echoue autant, ce n'est
       * pas la cle, c'est que dRPC ne sert pas cette chaine. Le releve
       * repondait deja a la question, il suffisait de la lui poser. Envoyer
       * quelqu'un renouveler une cle innocente coute une soiree et ne repare
       * rien. */
      const memeSansCle = pub.essais >= NOEUD_MORT_ESSAIS && pub.reussites === 0;
      remede = 'THE KEYED NODE FAILS EVERY SINGLE TIME (' + kc.essais + ' calls, 0 successes, '
        + 'last refusal: « ' + (kc.dernierEchec || '?') + ' »). So this is not a quota being hit.'
        + (memeSansCle
            ? ' And the PUBLIC dRPC node fails in exactly the same way (' + pub.essais + ' calls, '
              + '0 successes, « ' + (pub.dernierEchec || '?') + ' ») — and that one uses no key at '
              + 'all. So it is not the key: dRPC does not serve chain 4663, with or without one. '
              + 'Renewing the key would change nothing. What is needed is ANOTHER RPC provider for '
              + 'this chain — or none, and then the official node stands alone, which is exactly '
              + 'what makes the call budget run out.'
            : ' The key is not accepted at all. Check on drpc.org that the key still exists and '
              + 'that the « robinhood » network is among those it covers.')
        + (mus.length
            ? ' What is already handled, with nothing to touch: the colony has learned it does '
              + 'not serve ' + mus.join(', ') + ', and no longer counts it in the rotation — so it '
              + 'costs no time on each read. An hourly check watches for it coming back.'
            : '');
    } else if (process.env.DRPC_API_KEY && kc.reussites > 0 && kc.essais - kc.reussites > kc.reussites) {
      remede = 'The key works (' + kc.reussites + ' successful reads) but refuses more often than '
        + 'it accepts: there, the quota really is being hit. The per-node readout is in the "What '
        + 'is being read" panel.';
    } else if (process.env.DRPC_API_KEY && kc.reussites > 0) {
      remede = 'The key works (' + kc.reussites + '/' + kc.essais + '). The refusals counted here '
        + 'come mostly from the public nodes, which only act as backup — that is their job, and it '
        + 'costs no lost read as long as the key answers.';
    } else if (process.env.DRPC_API_KEY) {
      remede = 'A dRPC key is set but the keyed node has not been called yet. If that persists, '
        + 'the server has not been redeployed since: a variable set after the last deployment is '
        + 'not seen by the running process.';
    } else if (SECOURS_POSE) {
      const sc = s('chaine2');
      remede = 'Already in place: ' + SECOURS_NOM + ' (' + sc.reussites + '/' + sc.essais + ' reads '
        + 'answered). The figures above are per node: refusals on the official node are its shared '
        + 'limit, and nothing to set; refusals on the dedicated node are explained on its dashboard '
        + '(quota reached, or a wrong URL). ' + RPC_SECOURS_PLUS;
    } else {
      /* Pas dRPC : la colonie a mesure elle-meme qu'il ne sert pas la chaine
         4663, avec ou sans cle. On nomme le fournisseur qui la sert. */
      remede = RPC_SECOURS_COMMENT;
    }
    /* ---- ET LE SECOURS NE RATTRAPE PLUS RIEN ----
     * Depuis l'age minimum d'achat, un jeton qu'on examine a deux heures ou
     * plus demande une centaine de milliers de blocs. Le noeud de secours
     * plafonne a dix mille : il n'est meme plus candidat pour compter les
     * porteurs. Le dire change ce qu'il faut faire — ce n'est plus « le
     * secours prendra le relais », c'est « il n'y a plus de secours ». */
    const P0 = planchers();
    /* La limite du secours est celle qu'il a ANNONCEE, pas un chiffre ecrit
       ici : Alchemy en forfait gratuit dit dix blocs, dRPC dix mille. */
    const n2 = noeuds().find((n) => n.cle === 'chaine2');
    const cap2 = n2 ? n2.plageLogs : RPC_SECOURS_PLAGE;
    if (P0.ageMin > 17 || cap2 < 1000)
      remede += ' Worth noting: with a minimum buy age of '
        + Math.round(P0.ageMin / 60 * 10) / 10 + ' h, one block read needs about '
        + Math.round(P0.ageMin * 60 / BLOC_SECONDES / 1000) + ',000 blocks. The backup node caps '
        + 'at ' + cap2.toLocaleString('en-US') + ' blocks'
        + (cap2 < 1000
            ? ' — that is what its plan allows for eth_getLogs (Alchemy\'s Free tier says 10), a plan '
              + 'limit rather than a quota, so the dashboard shows nothing exceeded; a paid plan lifts it'
            : '')
        + ': it can no longer serve ANY holder count, only the block number and the '
        + 'Cobaye\'s trial. The official node is therefore the only one able to count holders, and '
        + 'when it saturates they all turn to "unknown".';
    dis('haute', 'The chain nodes are refusing ' + Math.round(echecs / total * 100) + '% of reads',
      echecs + ' refusals out of ' + total + ' calls'
      + (date ? ' over the last ' + NOEUDS_FENETRE_H + ' h' : '') + ' — but not in the same place. ' + detail
      + '. Every refusal turns a token we could have judged into an "unknown", and an unknown '
      + 'never earns points: the token is set aside for a reason that has nothing to do with it.',
      remede);
  }

  const gk = s('goplusCle');
  if (goplusIdentifie() && gk.essais > 0 && gk.reussites === 0)
    dis('haute', 'The GoPlus key is set but the token is refused',
      'The signature was not accepted (' + (gk.dernierEchec || 'reason unknown') + '). Safety '
      + 'reads continue WITHOUT authentication — that is, exactly as before the key, so nothing '
      + 'is broken, but the rate limit stays everyone else\'s.',
      'Check that GOPLUS_APP_KEY and GOPLUS_APP_SECRET really are the two halves of the same '
      + 'pair, and that the server clock is right: time goes into the signature, and a few '
      + 'minutes of drift are enough to have it refused.');
  if (process.env.GOPLUS_APP_KEY && !process.env.GOPLUS_APP_SECRET)
    dis('haute', 'GOPLUS_APP_KEY is set without GOPLUS_APP_SECRET',
      'These are not two ways in: it is a two-piece lock. The key alone signs nothing, and reads '
      + 'continue unauthenticated.',
      'Set GOPLUS_APP_SECRET as well, from the same GoPlus screen.');

  if (cleCoingecko() && cgPorte === 'libre')
    dis('haute', 'The CoinGecko key is set but refused',
      'It was tried on Demo (api.coingecko.com) and on Pro (pro-api.coingecko.com): both refused '
      + 'it. Reads continue over free access — that is, exactly as before the key, so nothing is '
      + 'broken, but the key is doing nothing.',
      'Check the key at coingecko.com/en/developers/dashboard, then redeploy. A variable set '
      + 'after the last deployment is not seen by the running process.');

  /* ---- UNE PORTE RETENUE QUI NE SERT RIEN EST PIRE QU'UNE PORTE REFUSEE ----
   * Refusee, elle declenchait l'alerte ci-dessus. Retenue et fausse, elle ne
   * disait rien : mesure du 10 septembre, `porte: "demo"`, 330 essais, zero
   * reussite, et pas une alerte. C'est exactement le cas qu'il faut voir. */
  {
    const cg = (E.services || {}).coingecko;
    if (cleCoingecko() && cgPorte && cgPorte !== 'libre' && cg && cg.essais >= 20 && !cg.reussites)
      dis('haute', 'The CoinGecko key is accepted but every read through it fails',
        'The probe kept the ' + String(cgPorte).toUpperCase() + ' door, and the ' + cg.essais
        + ' reads that went through it have all fallen back to free access. A paid key answering '
        + 'on the wrong door does exactly this: it is accepted once, then refuses every read. '
        + (cg.dernierEchec ? 'Last refusal: « ' + cg.dernierEchec + ' ». ' : '')
        + 'Nothing is broken — reads continue over free access, which is the shared queue the key '
        + 'was bought to leave.',
        'Check on coingecko.com/en/developers/dashboard which plan the key belongs to: a Demo key '
        + 'goes through api.coingecko.com, a paid one through pro-api.coingecko.com. The door is '
        + 're-probed on its own after ' + CG_RESONDE_ECHECS + ' failures in a row.');
  }

  if (!process.env.ANTHROPIC_API_KEY)
    dis('moyenne', 'The Advisor is off: no Anthropic key',
      'The agents judge on rules and on what they have measured. A model\'s view on borderline '
      + 'cases — the ones landing a few points from the threshold — is not available.',
      'Set ANTHROPIC_API_KEY in the Railway variables. One key is enough: the Advisor is only '
      + 'called on borderline cases, a few times per turn.');

  /* ==========================================================================
   * CE QUI EST FAIT NE S'AFFICHE PLUS, ET CE QUI MANQUE EST NOMME
   *
   * « Faudrait retirer ce qui est fait et être plus précis sur les demandes :
   *   s'ils ont besoin d'une API d'un site en particulier ou autre. »
   *
   * Les trois alertes qui suivent lisaient un compteur cumule : elles
   * reclamaient un noeud deja pose, et « rien a fournir » n'est pas une
   * demande. Elles lisent maintenant le releve date, et chaque remede dit
   * trois choses dans l'ordre : ce qui est deja en place, ce qui reste, et OU
   * l'obtenir — le site, la variable, le redeploiement. Une alerte dont le
   * remede est « rien » n'existe plus : l'audit garde le chiffre.
   * ======================================================================== */
  const budget24 = recents('budget', JOUR_MS).length;
  if (budget24 >= 5) {
    const sc = s('chaine2');
    dis('basse', 'The call budget (' + BUDGET_TOUR + ' calls per turn) was reached ' + budget24
        + ' times in the last 24 h',
      'New tokens waited for the next turn for want of calls left in this one. They are not '
      + 'lost: they come back next turn, a few minutes older.',
      SECOURS_POSE
        ? 'Already in place: a dedicated node (' + SECOURS_NOM + ', ' + sc.reussites + '/'
          + sc.essais + ' reads answered), and the budget already follows it — ' + BUDGET_TOUR
          + ' calls per turn instead of 26. Nothing more to set for free. ' + RPC_SECOURS_PLUS
        : RPC_SECOURS_COMMENT + ' The budget goes from 26 to 60 calls per turn by itself.');
  }

  /* Perdues de vue cette semaine : sans prix relu, ou sur un prix inutilisable.
     Le remede est un REGLAGE, chiffre des deux cotes : ce qu'un plancher plus
     haut aurait refuse, et ce qu'il aurait coute parmi les positions qui ont
     rendu un vrai resultat la meme semaine. */
  {
    const SEMAINE = 7 * JOUR_MS;
    const perdus = recents('abandon', SEMAINE), aber = recents('aberrant', SEMAINE);
    const vues = perdus.concat(aber);
    if (vues.length) {
      const liqs = vues.map((x) => Number(x.liq) || 0).filter((v) => v > 0).sort((a, b) => a - b);
      const plancherLiq = Math.round(planchers().liq);
      let remede;
      if (liqs.length) {
        const propose = Math.ceil((liqs[liqs.length - 1] + 1) / 100) * 100;
        const res = recents('resultat', SEMAINE);
        const coute = res.filter((x) => (Number(x.liq) || 0) < propose);
        const gagnantes = coute.filter((x) => x.r > 0).length;
        remede = 'Nothing to install: this is a setting. The buy floor is $' + plancherLiq
          + ' of liquidity now; these ' + liqs.length + ' were bought with $' + Math.round(liqs[0])
          + '–$' + Math.round(liqs[liqs.length - 1]) + '. A floor of $' + propose
          + ' would have refused all of them — and also ' + coute.length + ' of the ' + res.length
          + ' positions that closed on a real result this week (' + gagnantes + ' of those '
          + coute.length + ' were winners). If that price is right for you: set LIQ_ACHAT_MIN='
          + propose + ' in the Railway variables and redeploy. If not, leave it: this is what '
          + 'buying that small costs, ' + vues.length + ' stake(s) returned untouched.';
      } else {
        remede = 'Nothing to install: this is a setting (LIQ_ACHAT_MIN, the liquidity floor, $'
          + plancherLiq + ' now). These entries carry no liquidity figure yet; the next ones '
          + 'will, and this line will then say which floor would have refused them, and what it '
          + 'would have cost.';
      }
      dis(vues.length > 3 ? 'haute' : 'moyenne',
        vues.length + ' position(s) closed without a result this week — ' + perdus.length
          + ' abandoned for want of a price, ' + aber.length + ' on an unusable price',
        'Abandoned: the price could never be re-read, not once, until the deadline expired. '
        + 'Unusable: the re-read price implied a move impossible for that pool — very low-decimal '
        + 'tokens, or drained pools. Either way the stake was given back and nobody learned '
        + 'anything: we do not invent a zero result to close things tidily, that zero would enter '
        + 'the agents\' memory as an observation when nothing was observed.',
        remede);
    }
  }

  /* ==========================================================================
   * ELLE DIT ELLE-MEME POURQUOI ELLE N'ACHETE PAS
   *
   * « Regarde pourquoi le bot ne trade pas. »
   *
   * Il a fallu relever l'etat a la main et compter les refus un par un pour
   * repondre. La colonie avait les chiffres : elle ne savait pas les dire.
   *
   * Ce qui est nomme, c'est LA regle qui bloque — pas « rien ne passe ». Trois
   * filtres qui refusent chacun un tiers ne se corrigent pas comme un seul qui
   * refuse tout, et l'ecart entre les deux est toute la difference entre
   * « change ce reglage » et « change de strategie ».
   *
   * Chaque famille porte le REGLAGE qui la gouverne : une alerte qui dit ce
   * qui bloque sans dire quoi toucher fait chercher dans le code.
   * ======================================================================== */
  const REGLAGES = [
    /* ---- LES MOTIFS SUIVENT LES PHRASES ----
     * Ces expressions reconnaissent le TEXTE du refus pour nommer le reglage
     * qui le gouverne. Les phrases sont passees a l'anglais ; un motif reste
     * en francais ne casse rien de visible — il rend juste « aucune variable »
     * pour une regle qui en a une, et l'alerte envoie alors chercher dans le
     * code un chiffre qui est dans l'environnement. Les deux formes sont
     * gardees : l'audit contient encore des cles ecrites avant la bascule. */
    [/below the buy floor|sous le plancher d'achat/, 'LIQ_ACHAT_MIN / MC_ACHAT_MIN'],
    [/above the buy ceiling|au-dessus du plafond/, 'MC_ACHAT_MAX'],
    [/too young|trop jeune/, 'AGE_ACHAT_MIN'],
    [/paying the top|on paierait le sommet/, 'PUMP_MAX_M#/PUMP_MAX_H#'],
    [/already down|deja tombe/, 'DUMP_MAX_M#/DUMP_MAX_H#'],
    [/^missing:|il manque :/, 'SOCIAUX_EXIGES'],
    [/no public presence/, 'SOCIAUX_EXIGES'],
    [/score too low|note trop basse/, 'the entry threshold, which the colony moves itself'],
    [/not ETH: a real order could not follow it|quoted in something other than ETH/, 'PAIRES_ETH_SEULES'],
    [/not indexed by DexScreener|pas encore verifiable/, 'SOCIAUX_EXIGES (the rule waits for DexScreener)'],
    [/^pre-index would-buy/, 'CAPTURE_PREINDEX (observe: shadow only; reel: buys)'],
    /* Les regles qui n'ont PAS de variable : le dire aussi. Une famille sans
       reglage laisserait chercher une variable qui n'existe pas — c'est pire
       que de ne rien indiquer. */
    [/not a market any more|ce n'est plus un marche/, 'no variable: Scout rule, in the code'],
    [/nothing to sell into|rien a vendre dedans/, 'no variable: Scout rule, in the code'],
    [/holder holds|porteur tient/, 'no variable: Whale rule, in the code'],
    [/nobody holds|aucune ne le garde|none of them holds it/, 'no variable: Whale rule, in the code'],
    [/honeypot|tax|proprietaire|taxe|self-destruct|auto-destruction/, 'no variable: contract safety'],
    [/exit is blocked|la sortie est bloquee|lets you in, not out/, 'no variable: the Cobaye\'s trial'],
  ];
  const reglageDe = (k) => {
    const r = REGLAGES.find((x) => x[0].test(k));
    return r ? r[1] : 'no variable: rule written in the code';
  };
  const sansAchat = E.toursSansAchat || 0;
  const vus = E.refusVus || 0;
  /* Douze refus, pas trente : en dessous les parts sont du bruit — « 50 % »
     sur deux jetons ne designe rien — mais au-dessus la regle dominante se
     lit deja, et attendre trente laisserait la colonie muette pendant une
     heure alors qu'elle sait deja quoi dire. */
  /* ==========================================================================
   * LE CONTROLE DE CONTRAT QUI NE TOURNE PLUS
   *
   * Le Warden est l'agent qui lit le contrat : honeypot, taxes, pouvoirs du
   * proprietaire. Il commence par `if (!g.have) return null` — s'il n'a rien
   * lu, il se tait, et c'est la bonne decision : faire dire « rien a
   * signaler » a un silence serait inventer une garantie.
   *
   * Mais releve sur la colonie : 0 refus sur 3 218 jetons, parce que GoPlus
   * n'a rien rendu 3 095 fois. Un agent qui ne refuse jamais RESSEMBLE a un
   * agent permissif ; celui-ci est simplement aveugle, et la difference est
   * toute la difference. L'alerte precedente l'a d'ailleurs lu comme « criteres
   * incoherents entre agents » — le diagnostic etait faux parce que le chiffre
   * ne disait pas ce qui manquait.
   *
   * Le Cobaye devait couvrir ce trou en simulant l'achat et la vente. Il le
   * fait quand il peut : 38 blocages sur 76. Mais 37 fois il n'a pas pu
   * conclure, et un resultat incertain N'ARRETE PAS l'achat — condamner sur
   * une lecture ratee serait pire. Consequence : des jetons sont achetes avec
   * AUCUN controle de contrat qui ait reellement tourne.
   *
   * On ne change pas la regle : bloquer sur l'incertain arreterait presque
   * tout, et inventer une garantie serait pire que de ne rien dire. On rend
   * le trou VISIBLE, parce qu'un risque qu'on ne voit pas ne se decide pas.
   * ======================================================================== */
  /* Sur la journee, pas depuis le premier jour : « 3 986 fois muet » ne dit
     pas si GoPlus repond mieux depuis qu'on a pose une cle. Et le remede nomme
     le site, la variable et ce qui restera trou meme avec la cle. */
  {
    const w = recents('warden', JOUR_MS);
    const muetsL = w.filter((x) => !x.lu);
    const muets = muetsL.length;
    /* Sous vingt minutes, GoPlus n'a souvent pas encore le jeton : c'est la
       jeunesse, pas une panne. Au-dela, il devrait l'avoir — et un silence
       la est une question a poser a la cle, pas a la structure. */
    const AGE_CONNU = 20;
    const vieuxMuets = muetsL.filter((x) => typeof x.age === 'number' && x.age >= AGE_CONNU).length;
    const jeunesMuets = muetsL.filter((x) => typeof x.age === 'number' && x.age < AGE_CONNU).length;
    const cob = recents('cobaye', JOUR_MS);
    const bloques = cob.filter((x) => x.verdict === 'bloque').length;
    const incs = cob.filter((x) => x.verdict === 'incertain');
    /* ---- SUR CETTE CHAINE, GOPLUS N'INDEXE PRESQUE RIEN ----
     * L'alerte envoyait « verifier le forfait et le quota de la cle » : la cle
     * etait acceptee 241 fois sur 241, et 355 jetons de plus de vingt minutes
     * revenaient vides quand meme. Mesure le 8 septembre, jeton par jeton :
     * douze heures apres leur naissance, 3 sur 18 sont connus de GoPlus ;
     * cinq heures apres, 1 sur 34 ; tous les autres rendent la fiche vide
     * (is_in_dex = 0). Ce n'est pas la cle, c'est la couverture de la chaine
     * 4663 chez GoPlus. Le Warden lit le bytecode a la place : si cette
     * lecture couvre les silences, il n'y a rien a fournir — et une alerte
     * sans demande n'existe plus. Reste une alerte quand le CODE non plus
     * n'a pas pu etre lu : la, le trou est celui du noeud. */
    const lusParLeCode = muetsL.filter((x) => x.code).length;
    const drapeaux = muetsL.filter((x) => x.drapeau).length;
    const codeCouvre = muets > 0 && lusParLeCode >= muets * 0.8;
    if (w.length >= 50 && muets > w.length / 2 && (!goplusIdentifie() || (vieuxMuets >= w.length / 4 && !codeCouvre))) {
      const raisons = {};
      for (const x of incs) { const k = x.raison || 'reason not recorded'; raisons[k] = (raisons[k] || 0) + 1; }
      const top = Object.entries(raisons).sort((a, b) => b[1] - a[1])[0];
      const gk = s('goplusCle');
      const gp = s('goplus');
      let remede = goplusIdentifie()
        ? 'Already in place: the GoPlus pair is set'
          + (gk.reussites ? ' and accepted (access token obtained ' + gk.reussites + '/' + gk.essais + ' times)' : '')
          + '. Yet ' + vieuxMuets + ' tokens older than ' + AGE_CONNU + ' min came back empty — and on this chain that is '
          + 'not the key: GoPlus indexes few chain-4663 tokens even hours later (measured 8 Sep, one by one: 3 of 18 '
          + 'known after twelve hours, 1 of 34 after five; the rest answer an empty sheet). The Warden reads the '
          + 'bytecode instead: ' + lusParLeCode + ' of the ' + muets + ' silent ones were read on-chain today ('
          + drapeaux + ' with a mint, blacklist, pause or fee switch). '
          + (lusParLeCode < muets * 0.8
              ? 'The other ' + (muets - lusParLeCode) + ' could not be read either: the node refused eth_getCode, and '
                + 'that hole is the node\'s — ' + (SECOURS_POSE ? 'the dedicated node is in place, so watch its refusals in the services card.' : RPC_SECOURS_COMMENT)
              : 'Nothing to supply.')
          + (gp.dernierEchec ? ' (last GoPlus refusal: « ' + gp.dernierEchec + ' »)' : '')
          + ' A silence is re-read after 8 min instead of 6 h, so a token indexed late gets its check on its next examination.'
        : 'What to supply: a GoPlus API pair. gopluslabs.io → sign in → « API » → « Create App '
          + 'Key » (free tier) gives an App Key and an App Secret: set GOPLUS_APP_KEY and '
          + 'GOPLUS_APP_SECRET in the Railway variables, redeploy. It raises the rate limit and the '
          + 'coverage; it does not index a three-minute-old token, so part of the hole stays — the '
          + 'Cobaye covers that part.';
      /* Rapport du 27/09 : une erreur de GoPlus n'est pas un jeton inconnu. */
      const erreursG = muetsL.filter((x) => x.erreur).length;
      if (erreursG) {
        /* 1 et 2 portent une fiche, 2020/2021 sont des silences : pas des erreurs. */
        const codes = Object.keys(E.compteurs || {}).filter((k) => /^goplusCode_/.test(k) && !/^goplusCode_(1|2|2020|2021)$/.test(k))
          .map((k) => k.slice(11) + ' ×' + E.compteurs[k]).join(', ');
        remede += ' Of the ' + muets + ' silences today, ' + erreursG + ' were GoPlus REFUSING the read, not '
          + 'GoPlus not knowing the token' + (codes ? ' (error codes since counting began: ' + codes + ')' : '')
          + ': 4029 is its rate limit, 4012 a rejected signature.';
      }
      if (top) {
        remede += ' The Cobaye\'s trial was inconclusive ' + incs.length + ' time(s) today, mostly « '
          + top[0] + ' » (' + top[1] + ').';
        if (/no known holder/.test(top[0]))
          remede += SECOURS_POSE
            ? ' That needs the token\'s transfers read on-chain: the dedicated node is in place, so what '
              + 'is left is its eth_getLogs window (RPC_SECOURS_PLAGE) and the token\'s youth — nothing '
              + 'else to supply.'
            : ' That needs the token\'s transfers read on-chain, which the public node refuses under '
              + 'load. ' + RPC_SECOURS_COMMENT;
        else if (/market maker/.test(top[0]))
          remede += ' No variable for that one: the trial needs a market maker seen in the transfers, '
            + 'and a pool that only has an id has none yet. Nothing to supply.';
      }
      dis('haute', 'The contract check ran blind on ' + muets + ' of ' + w.length
          + ' tokens in the last 24 h',
        'The Warden reads the contract — honeypot, taxes, owner powers — through GoPlus, and GoPlus '
        + 'returned nothing for those: ' + jeunesMuets + ' were under ' + AGE_CONNU + ' min old when read (GoPlus '
        + 'rarely has those yet), ' + vieuxMuets + ' were older (it should know those). '
        + 'It stays quiet when it has read nothing, and that is right: '
        + 'saying « nothing to report » about a silence would be inventing a guarantee. The Cobaye '
        + 'covers the hole by trying the exit: ' + bloques + ' block(s) out of ' + cob.length
        + ' trials today, ' + incs.length + ' inconclusive — and an inconclusive trial does not stop '
        + 'a buy, condemning on a failed read would be worse.',
        remede);
    }
  }

  if (sansAchat >= 20 && vus >= 12) {
    /* ---- UN REPORT N'EST PAS UN REFUS ----
     *
     * L'alerte annoncait « trop jeune : 30 % des refus » et faisait lire une
     * perte de flux. Ce n'en est pas une : le jeton est mis de cote et REPRIS
     * des qu'il a l'age — c'est ce que fait la reprise par l'age, et
     * SURV_MAX est dimensionne pour qu'il soit encore en memoire a ce
     * moment-la. Les compter avec les refus definitifs pousse a bouger le
     * reglage qui coute le moins, et a laisser celui qui bloque vraiment.
     *
     * Les deux sont donc separes, et l'age est nomme pour ce qu'il est. */
    const estReport = (k) => REFUS_AGE.test(k);
    const tous = Object.keys(E.refusFamilles || {})
      .map((k) => ({ k, n: E.refusFamilles[k] }));
    const reports = tous.filter((f) => estReport(f.k)).reduce((a, b) => a + b.n, 0);
    const fam = tous.filter((f) => !estReport(f.k)).sort((a, b) => b.n - a.n).slice(0, 3);
    const fermes = Math.max(1, vus - reports);
    /* ---- ET CE QUE LE PANNEAU DIT DE CHACUNE ----
     * « Si un seul reglage fait la moitie des refus, c'est celui-la qu'il
     * faut bouger. » Releve le 8 septembre : « quoted in something other
     * than ETH », 43 % des refus — et 18 % de ses ecartes montent, contre
     * 37 % de ce qui est achete. Cette regle PROTEGE ; la bouger aurait
     * fait acheter plus, et plus mal. La part des refus dit ce qui bloque,
     * pas ce qui coute : le panneau seul le sait, et l'alerte le lit
     * avant de nommer un reglage. Le verdict est celui de la page,
     * relatif a ce qui est achete. */
    for (const f of fam) f.a = auditDeFamille(f.k);
    const ditVerdict = (a) => a.verdict === 'costs'
        ? ' — the panel says it COSTS: ' + a.p + '% of what it set aside went up, against ' + (a.refP === null ? 25 : a.refP) + '% for what was bought (' + a.n + ' followed)'
      : a.verdict === 'protects'
        ? ' — the panel says it protects: ' + a.p + '% went up against ' + a.refP + '% for what was bought (' + a.n + ' followed)'
      : a.verdict === 'same'
        ? ' — the panel cannot tell yet: ' + a.p + '% went up, about the same as the ' + a.refP + '% of what was bought'
        : ' — the panel has not followed enough of them yet (' + a.n + ')';
    const dit = fam.map((f) => '« ' + f.k + ' » : ' + Math.round(f.n / fermes * 100)
      + '% of refusals (setting: ' + reglageDe(f.k) + ')' + ditVerdict(f.a));
    const chere = fam.find((f) => f.a.verdict === 'costs');
    const heures = Math.round(sansAchat * (CADENCE_MS / 3600000) * 10) / 10;
    const ry = rythmeSilence(heures);
    dis(ry.gravite, 'Nothing bought for ' + sansAchat + ' turns (' + heures + ' h)',
      ry.phrase + ' This is not a fault: every token is read properly and judged properly.'
      + (reports ? ' Of the last ' + vus + ' examined, ' + reports + ' are only SET ASIDE until '
        + 'they reach the required age — they come back, they are not lost.' : '')
      + (dit.length ? ' What REALLY stops them, on the other ' + fermes + ' — '
        + dit.join(' · ') + '.' : ''),
      /* ---- LA REGLE DES PAIRES ETH EST UN CHOIX, PAS UN REGLAGE A BOUGER ----
       * Depuis qu elle existe, elle domine les refus (71 % le 4 septembre) et
       * l alerte disait « si un seul reglage fait la moitie des refus, c est
       * celui-la qu il faut bouger ». Pas celui-la : le baisser ferait acheter
       * au papier des paires qu aucun ordre reel ne peut suivre. On le dit, et
       * on renvoie aux regles suivantes. */
      (fam.length && /quoted in something other than ETH|not ETH/.test(fam[0].k) && fam[0].n >= fermes / 2
        ? 'The top one is deliberate: « quoted in something other than ETH » keeps the paper on pairs a real '
          + 'order can follow, and fewer buys is its price — on this chain most new tokens are launched against '
          + 'tokenised stocks or gold. PAIRES_ETH_SEULES=0 would have the paper buy them again, and the mirror '
          + 'could follow none of them. Look at the next rules instead. '
        : '')
      + (chere
        ? 'The one to move is « ' + chere.k + ' » (setting: ' + reglageDe(chere.k) + '): it blocks '
          + Math.round(chere.n / fermes * 100) + '% of the refusals AND the panel says it costs — its rejects go up more often than what was bought. '
        : 'None of these is the one to move today: the panel says each of them protects, or cannot tell yet. '
          + 'A rule worth moving would show its rejects going up MORE often than what was bought; the share of refusals '
          + 'alone says what blocks, not what costs. The shortage is the chain\'s, not a setting\'s. ')
      + 'The rules stack: a token has to clear EVERY bound at once, and on this chain very few then '
      + 'remain. The "what becomes of the rejected" panel says, for each rule, what the tokens it set '
      + 'aside went on to do: that is the only way to know whether it protects or whether it costs.');
  }

  return out;
}


/* ==========================================================================
 * LE CONSEILLER
 *
 * « Je peux rajouter l'API Claude pour avoir un cerveau amélioré de décision
 *   et réorganisation. Utilise le modèle Haiku, et avec l'API tous les agents
 *   peuvent l'utiliser pour s'améliorer. »
 *
 * ---- CE QU'IL FAIT, ET CE QU'IL NE PEUT PAS FAIRE ----
 *
 * Il donne un AVIS sur les cas limites : les jetons qui tombent a quelques
 * points du seuil, ceux ou la note ne tranche pas. C'est la que son apport est
 * reel — sur un honeypot ou sur une note de 12, il n'y a rien a arbitrer.
 *
 * Son avis vaut au plus huit points de note, dans un sens ou dans l'autre. Il
 * ne peut PAS lever un veto : un contrat piege reste refuse quoi qu'il en
 * pense. Il ne peut PAS toucher a une mise : les bornes du Banquier ne sont
 * negociables par personne. C'est la meme frontiere que pour les autres agents,
 * et elle vaut d'autant plus pour celui-la qu'on ne peut pas relire son
 * raisonnement ligne a ligne.
 *
 * ---- ET IL REPOND DE SES AVIS ----
 *
 * Son verdict devient une case de memoire comme celles des autres : « le
 * conseiller etait favorable » vaut ce que les positions ouvertes la-dessus ont
 * rendu. S'il se trompe, son influence se reduit toute seule, par le meme
 * mecanisme qui degonfle une case dispersee. On ne lui fait pas confiance parce
 * qu'il est un modele ; on lui fait confiance dans la mesure ou son releve le
 * merite.
 *
 * ---- CE QU'IL RECOIT ----
 *
 * Uniquement des chiffres DEJA LUS, et l'indication explicite de ce qui n'a pas
 * pu l'etre. Il n'a aucun moyen d'aller chercher quoi que ce soit, et on ne lui
 * demande jamais d'estimer une valeur manquante : un « inconnu » comble par un
 * modele est exactement le genre de chiffre qui a l'air d'une donnee.
 *
 * Sans cle, il est simplement eteint, et la page le DIT.
 * ======================================================================== */
const CONSEIL_MODELE = 'claude-haiku-4-5-20251001';
const CONSEIL_MAX_PAR_TOUR = 3;
const CONSEIL_MARGE = 12;        /* on ne le consulte que dans cette bande autour du seuil */
const CONSEIL_POIDS = 8;         /* et son avis pese au plus huit points */

function conseillerActif() { return !!process.env.ANTHROPIC_API_KEY; }

/* La consigne est en anglais parce que le « pourquoi » qu'elle rend est
   AFFICHE tel quel sur une page anglaise. Traduire sa reponse apres coup la
   reecrirait, et une phrase reecrite n'est plus celle qu'il a ecrite. Les
   trois valeurs d'avis, elles, restent telles quelles : ce sont des cles. */
const CONSEIL_SYSTEME =
  'You advise a colony of agents that scores VERY YOUNG tokens (a few minutes old) on Robinhood '
+ 'chain 4663. Its treasury is paper: nothing is signed.\n\n'
+ 'You are given ONLY measurements already read. When a field reads "unknown", it means the '
+ 'service did not answer: NEVER guess its value, and draw no favourable conclusion from it. '
+ 'An unknown is not a good sign.\n\n'
+ 'The dominant risk at this age is the rug pull: a drained pool, extreme concentration, volume '
+ 'manufactured by a single wallet, a token already down.\n\n'
+ 'Answer ONLY with a JSON object, no text around it:\n'
+ '{"avis":"favorable"|"reserve"|"defavorable","points":<integer from -8 to 8>,"pourquoi":"<20 words max, in English>"}\n'
+ 'Be strict: the colony sees hundreds of tokens and keeps only a few. When in doubt, "reserve" '
+ 'with 0 points.';

function fiche(t) {
  const c = t.chaine || {}, g = t.g || {}, x = t.trades || {}, d = t.dex || {}, h = (t.tx || {}).h1 || {};
  /* Les noms de champs partent tels quels dans le message : ils sont donc
     ecrits dans la langue du prompt, sinon le modele lit une fiche francaise
     sous une consigne anglaise et doit deviner la correspondance. */
  const ou = (v, s) => (v === null || v === undefined) ? 'unknown' : (s ? s(v) : v);
  return {
    symbol: t.sym, age_minutes: Math.round(t.minutes || 0),
    found_via: t.origine || 'pools',
    liquidity_usd: Math.round(t.liq || 0),
    market_cap_usd: Math.round(t.mc || 0),
    change_5min_pct: t.ch_m5, change_1h_pct: t.ch_h1,
    buys_1h: h.buys || 0, sells_1h: h.sells || 0, buyers_1h: h.buyers || 0,
    holders_read_in_blocks: c.vu ? ou(c.porteurs) : 'unknown',
    largest_holder_share_pct: c.vu ? ou(c.top) : 'unknown',
    burned_share_pct: c.vu ? ou(c.brule) : 'unknown',
    addresses_skipped_as_pool: c.vu ? (c.infra || 0) : 'unknown',
    contract_safety: g.have ? {
      buy_tax_pct: g.taxeSue ? g.buyTax : 'unknown',
      sell_tax_pct: g.taxeSue ? g.sellTax : 'unknown',
      code_verified: g.codeSu ? !g.unverified : 'unknown',
      can_mint: g.mintable, proxy_contract: g.proxy,
    } : 'unknown — the contract is too young to be indexed',
    trades_read: x.vu ? {
      count: x.n, distinct_buyers: x.acheteurs,
      largest_wallet_share_pct: x.partDuPlusGros, average_ticket_usd: x.moyen,
    } : 'unknown',
    socials: d.vu ? d.socials : 'unknown',
    pool_count: d.vu ? d.pools : 'unknown',
    colony_score: t.an ? t.an.score : null,
    score_needed_to_buy: seuilCourant(),
  };
}

async function conseille(t) {
  if (!conseillerActif()) return null;
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: CONSEIL_MODELE, max_tokens: 200, system: CONSEIL_SYSTEME,
        messages: [{ role: 'user', content: JSON.stringify(fiche(t)) }],
      }),
      signal: AbortSignal.timeout(12000),
    });
    if (!r.ok) {
      const txt = await r.text().catch(() => '');
      throw new Error(r.status + (r.status === 401 ? ' cle refusee'
        : r.status === 429 ? ' quota' : ' ' + txt.slice(0, 40)));
    }
    const j = await r.json();
    const brut = ((j.content || []).find((b) => b.type === 'text') || {}).text || '';
    const m = brut.match(/\{[\s\S]*\}/);
    if (!m) throw new Error('reponse illisible');
    const a = JSON.parse(m[0]);
    const avis = ['favorable', 'reserve', 'defavorable'].indexOf(a.avis) >= 0 ? a.avis : 'reserve';
    /* Son chiffre est BORNE ici, pas la-bas. Ce qui vient d'un modele passe par
       la meme porte etroite que le reste : il conseille, il ne decide pas. */
    let pts = parseInt(a.points, 10);
    if (!isFinite(pts)) pts = 0;
    pts = Math.max(-CONSEIL_POIDS, Math.min(CONSEIL_POIDS, pts));
    noteService('conseil', true);
    return { avis, points: pts, pourquoi: String(a.pourquoi || '').slice(0, 90) };
  } catch (e) {
    noteService('conseil', false, String(e.message || e).slice(0, 60));
    /* credit Anthropic epuise : le Conseiller tourne plus souvent que le chat,
       il le voit le premier — alerte privee au proprietaire (09/10/2026) */
    require('./alerte_solde').erreur('anthropic', e);
    return null;
  }
}

/* ---- LE REGARD SUR LA COLONIE ELLE-MEME ----
 * Ce qu'il en dit est ECRIT, et rien de plus : aucune suggestion de structure
 * n'est appliquee toute seule. Reordonner les gardes ou faire naitre un agent
 * se justifie par une mesure qu'on peut refaire ; une proposition de modele ne
 * se refait pas, et on ne peut pas la relire ligne a ligne. Elle a sa place
 * dans le journal, sous les yeux de quelqu'un — pas dans les commandes. */
/* ---- CE QUE LE REGARD LIT ----
 * Rapport du 27 septembre 2026 : il ne recevait que les agents `garde`, avec
 * des compteurs cumules. Il ne voyait ni l'Oracle (97,3 % de refus sur 76 h)
 * ni le Cobaye (78 %), et il concluait « whale miscalibrated » sur la seule
 * baleine visible. Il voit maintenant les deux, avec le silence de GoPlus qui
 * explique pourquoi le Warden ne refuse rien, et le nombre d'examens juste. */
function etatDuRegard() {
  const l = (E.derniers || []).slice(-20);
  const c = E.compteurs || {};
  return {
    tresorerie: Math.round(E.tresor), depart: DEPART, positions_fermees: E.trades,
    gagnantes: E.gains, seuil_actuel: seuilCourant(),
    vingt_derniers_rendements_pct: l,
    gardes: E.roster.filter((a) => a.role === 'garde' || a.role === 'note' || a.role === 'epreuve').map((a) => ({
      agent: a.key, role: a.role, vus: c[a.key + 'Vu'] || 0,
      refuses: c[a.key + 'Bloque'] || 0, appels_necessaires: coutDe(a, null),
    })),
    warden_sans_fiche_goplus: c.goplusMuet || 0,
    methode_de_mise: methodeApprise(),
    jetons_examines: c.examines || c.scoutVu || 0,
    reexamens_evites: c.reexamensEvites || 0,
  };
}
async function regardeLaColonie() {
  if (!conseillerActif()) return null;
  const etat = etatDuRegard();
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY,
                 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: CONSEIL_MODELE, max_tokens: 260,
        /* ---- ET LE REGARD REPOND EN ANGLAIS ----
         * Ce texte est affiche tel quel sur une page anglaise. Le modele
         * repond dans la langue de la consigne : la consigne passe donc a
         * l'anglais, plutot que de traduire sa reponse apres coup — une
         * phrase retraduite n'est plus celle qu'il a ecrite. */
        system: 'You are watching a colony of agents that scores very young tokens. Its treasury '
              + 'is paper. You are given its readout. In ONE sentence (30 words max), say what '
              + 'looks most questionable in how it operates, quoting a figure from the readout. '
              + 'No general advice, no pleasantries. If everything looks coherent, say so. '
              + 'Answer in English.',
        messages: [{ role: 'user', content: JSON.stringify(etat) }],
      }),
      signal: AbortSignal.timeout(12000),
    });
    if (!r.ok) throw new Error(String(r.status));
    const j = await r.json();
    const txt = (((j.content || []).find((b) => b.type === 'text') || {}).text || '').trim();
    if (!txt) return null;
    noteService('conseil', true);
    journal('regard', txt.slice(0, 240), null);
    return txt;
  } catch (e) { noteService('conseil', false, String(e.message || e).slice(0, 60)); return null; }
}

/* ==========================================================================
 * OU LA COLONIE REGARDE
 *
 * Elle triait par « le plus jeune d'abord » et prenait les dix premiers. Sur
 * cette chaine, ca voulait dire dix jetons de une a deux minutes — et c'est
 * precisement l'age ou elle est le plus aveugle : mesure sur douze d'entre eux,
 * DexScreener n'en connait qu'un, les chandelles n'en mesurent aucun, les
 * trades sont trop rares pour conclure sur dix. Elle depensait donc tout son
 * budget la ou il y a le moins a lire.
 *
 * ---- ET ON NE CHOISIT PAS L'AGE A SA PLACE ----
 *
 * « Entrer plus tot » et « entrer mieux renseigne » sont un arbitrage reel : a
 * deux minutes le mouvement est devant, a trente il est peut-etre fait. Trancher
 * ici reviendrait a inscrire une opinion dans le code, alors que toute la
 * machine est construite pour qu'elle apprenne les siennes.
 *
 * On repartit donc le regard sur quatre bandes d'age, en alternant. L'age est
 * DEJA un trait du Scout : des qu'il voit des positions se fermer dans chaque
 * bande, il apprend laquelle paie — et il l'apprend de ses propres resultats,
 * pas de ce que j'aurais suppose. Ce qu'il ne pouvait pas faire tant qu'il ne
 * regardait qu'une seule bande.
 * ======================================================================== */
const BANDES = [
  { max: 5, nom: '0-5 min' },
  { max: 20, nom: '5-20 min' },
  { max: 60, nom: '20-60 min' },
  { max: AGE_MAX_MIN, nom: '1-6 h' },
];
function parBandes(l) {
  const paniers = BANDES.map(() => []);
  for (const t of l) {
    let i = BANDES.findIndex((b) => t.minutes < b.max);
    if (i < 0) i = BANDES.length - 1;
    paniers[i].push(t);
  }
  for (const p of paniers) p.sort((a, b) => a.minutes - b.minutes);
  /* En alternant : chaque bande a sa chance a chaque tour, plutot qu'une seule
     qui prend tout parce qu'elle arrive en tete du tri. */
  const out = [];
  for (let k = 0; out.length < l.length; k++) {
    let pris = false;
    for (const p of paniers) if (p[k]) { out.push(p[k]); pris = true; }
    if (!pris) break;
  }
  return out;
}

/* ------------------------------------------------------------------ le tour */
let enCours = false;
/* ---- UN PRIX SANS DATE MENT ----
 * « Nos positions ouvertes ne bougent pas : +0.0 % · +$0.00 »
 * Elles bougeaient. C'est le chiffre affiche qui ne bougeait pas, et il ne
 * disait pas pourquoi. Une position ouverte ecrivait son prix d'entree ici, et
 * quand son jeton sortait des flux — ce qui arrive toujours, ils ne servent que
 * du neuf — plus rien ne le remplacait. L'ecran affichait donc l'ecart entre le
 * prix d'entree et le prix d'entree : exactement zero, presente comme une
 * cotation du moment.
 * Un prix porte desormais sa date. Passe ce delai il n'est plus une cotation,
 * c'est un souvenir, et la page doit ecrire « prix non relu » — ce qui est
 * vrai — plutot que « +0,0 % », qui est faux. */
const AGE_PRIX_MAX = 12 * 60e3;
const dernierPrix = {};
function posePrix(adr, p) { if (p > 0) dernierPrix[adr] = { p, t: Date.now() }; }
function prixFrais(adr) {
  const x = dernierPrix[adr];
  return (x && Date.now() - x.t <= AGE_PRIX_MAX) ? x.p : null;
}

/* ---- LES LECTURES PARESSEUSES ----
 * On ne paie un service que si un agent qui doit encore parler en a besoin.
 * C'est ce qui donne un sens a l'ordre des gardes : un refus precoce fait
 * economiser tous les appels d'apres, et ces appels-la sont exactement ce qui
 * limite le nombre de jetons qu'on arrive a examiner. */
/* ---- UN APPEL QUI NE PEUT PAS REPONDRE NE SE PAIE PAS ----
 * Mesure sur douze jetons de une a deux minutes :
 *   - les chandelles : 0 sur 12 exploitables (il faut quelques minutes de vie) ;
 *   - DexScreener : connait le jeton 1 fois sur 12 (il n'a pas encore indexe) ;
 *   - les trades : assez nombreux pour conclure 2 fois sur 12.
 * Chacun de ces appels etait paye, echouait a rendre quoi que ce soit
 * d'utilisable, et le trait sortait « inconnu ». Le budget d'appels d'un tour
 * partait donc pour l'essentiel dans des questions dont on pouvait savoir a
 * l'avance qu'elles n'avaient pas de reponse.
 * On garde la question pour plus tard, et on le DIT — « pas encore lisible a
 * cet age » n'est pas « le service est en panne ». */
function peutRepondre(b, t) {
  const m = t.minutes === null || t.minutes === undefined ? 999 : t.minutes;
  if (b === 'ohlcv' && m < 6)
    return 'no candles yet: ' + Math.round(m) + ' min old';
  if (b === 'dex' && m < 10)
    return 'DexScreener has not indexed it yet at ' + Math.round(m) + ' min';
  if (b === 'trades') {
    const h = (t.tx || {}).h1 || {};
    const n = (h.buys || 0) + (h.sells || 0);
    if (n < 5) return 'only ' + n + ' trade(s) in the hour: nothing to read';
  }
  return null;
}

/* ==========================================================================
 * CE QUE DEXSCREENER SAIT DES JETONS DE 4 A 10 MINUTES — MESURE SEULE
 *
 * Rapport du 27 septembre 2026. « oracle · not indexed by DexScreener yet »
 * est la seule ligne d'audit au-dessus de la reference : 56 % de montees
 * contre 26 % (n=474), strategie rejouee +20,7 % contre +4,3 %. Mais elle ne
 * prouve pas que ce refus coute des trades : ces jetons sont repris a partir
 * de 12 min, un second refus (presence, liens, Cobaye) reste compte ici, et
 * les refus d'age de 0 a 4 min montent aussi a 59-65 % — l'age explique une
 * part de l'ecart. La mesure « 1 sur 12 a 1-2 min » ci-dessus est perimee :
 * une sonde du 26/09 22:18 sur 60 pools de 0,9 a 9,8 min trouvait 38 jetons
 * connus de DexScreener, dont 4 seulement avec un lien public.
 *
 * Donc, avant de toucher a quoi que ce soit : a chaque tour, 1 a 2 jetons
 * refuses pour cette raison sont demandes a DexScreener. Le VERDICT NE CHANGE
 * PAS (le refus est deja pose), et le cache n'est PAS ecrit (`sansCache`) :
 * sinon la reprise de la minute 12 lirait un « absent » garde dix minutes, ou
 * un chiffre perime. Leur ombre porte ce que la sonde a vu, et la ligne
 * d'audit se decoupe en trois : connu avec 3 liens ou plus, connu avec moins,
 * inconnu. Environ 2 appels par tour.
 *
 * Ce qui decidera (rapport, proposition 4), et rien avant : la sous-ligne
 * « 3 liens ou plus » a n >= 100, monte plus que la reference au-dela du
 * bruit, strategie rejouee > +4,3 % sur au moins 50 rejeux, et l'age
 * n'explique pas l'ecart. */
const NON_INDEXE = 'not indexed by DexScreener yet';
const DEX_SONDE_PAR_TOUR = Math.max(0, Math.min(2, Math.round(nEnv('DEX_SONDE_PAR_TOUR', 2))));
const SONDE_DEX_LIGNES = {
  connu3: () => 'known, ' + sociauxMin() + '+ links',
  connuMoins: () => 'known, under ' + sociauxMin() + ' links',
  inconnu: () => 'unknown to DexScreener',
};
/** Les liens publics comptes comme `vetoOracle` les compte : par type. */
function typesDeLiens(d) {
  const a = new Set();
  for (const l of ((d && d.liens) || [])) {
    const ty = String(l.type || '').toLowerCase();
    a.add(ty === 'website' ? 'site' : ty);
  }
  return a.size;
}
async function sondeDexJeune(t) {
  compte('dexSonde');
  let d = null;
  try { d = await lisDex(t.addr, { sansCache: true }); } catch (e) { d = null; }
  let v, liens = null;
  if (!d || !d.vu) v = 'inconnu';
  else { liens = typesDeLiens(d); v = liens >= Math.max(1, sociauxMin()) ? 'connu3' : 'connuMoins'; }
  compte('dexSonde_' + v);
  return { v, liens, minutes: Math.round(t.minutes || 0) };
}
/* ==========================================================================
 * LES JETONS DE MOINS DE 4 MINUTES : AVEC OU SANS LIEN PUBLIC ? — MESURE SEULE
 *
 * Releve du 28 septembre 2026, 06:40 UTC (en direct) : « scout · too young:
 * under 10 min » n=393, 68 % de montees a 30 min, contre 26 % pour « achete
 * ou retenu » (n=279). Mais « no public presence at all » est la regle la plus
 * protectrice mesuree (4 % sur 1 565), et l'essai des jeunes du 27/09 a trouve
 * 207 jeunes sur 212 SANS aucun lien sur DexScreener (5 passes, 0 achete).
 * Les 68 % viennent-ils des jeunes qui ont un lien, ou de tous ? Personne ne
 * le sait : sous 4 min, DexScreener n'est jamais lu (`peutRepondre`).
 *
 * Donc, a chaque tour, jusqu'a DEX_SONDE_AGE_PAR_TOUR (2) jetons refuses pour
 * leur age dans la premiere tranche sont demandes a DexScreener, APRES le
 * verdict, qui ne change pas, et sans ecrire le cache (`sansCache`, comme
 * `sondeDexJeune`). Leur ombre porte ce qu'on a vu : connu sans lien, connu
 * avec au moins un lien, inconnu. La ligne d'audit N'EST PAS decoupee : la
 * borne d'age et le quota des jeunes la lisent pour DECIDER, la couper
 * changerait leurs decisions. La mesure vit a cote, dans `E.sondeAge`, jugee
 * comme l'audit : net du cout de la case a 30 min, montees >= +20 %,
 * effondrements <= -30 %, strategie rejouee. Rien d'autre ne la lit. */
const DEX_SONDE_AGE_PAR_TOUR = Math.max(0, Math.min(2, Math.round(nEnv('DEX_SONDE_AGE_PAR_TOUR', 2))));
const SONDE_AGE_LIGNES = { jeuneSansLien: 'known, no public link', jeuneAvecLien: 'known, 1+ public link', jeuneInconnu: 'unknown to DexScreener' };
async function sondeDexAge(t) {
  compte('dexSondeAge');
  let d = null;
  try { d = await lisDex(t.addr, { sansCache: true }); } catch (e) { d = null; }
  let v, liens = null;
  if (!d || !d.vu) v = 'jeuneInconnu';
  else { liens = typesDeLiens(d); v = liens >= 1 ? 'jeuneAvecLien' : 'jeuneSansLien'; }
  compte('dexSondeAge_' + v);
  return { v, liens, minutes: Math.round(t.minutes || 0) };
}
function ligneSondeAge(v) {
  if (!E.sondeAge || typeof E.sondeAge !== 'object') E.sondeAge = { depuis: Date.now(), lignes: {} };
  return E.sondeAge.lignes[v] || (E.sondeAge.lignes[v] = { n: 0, s: 0, montes: 0, effondres: 0, nStrat: 0, strat: 0 });
}
function noteSondeAge(o, r) {
  if (!o || !SONDE_AGE_LIGNES[o.sondeAge]) return;
  const a = ligneSondeAge(o.sondeAge);
  a.n++; a.s += r;
  if (r >= 20) a.montes++;
  if (r <= -30) a.effondres++;
}
function noteSondeAgeStrat(o, rs) {
  if (!o || !SONDE_AGE_LIGNES[o.sondeAge]) return;
  const a = ligneSondeAge(o.sondeAge);
  a.nStrat++; a.strat += rs;
}
/** Ce que la page montre : chaque sous-ligne, et la ligne entiere et la reference pour comparer. */
function sondeAgeBilan() {
  const S = E.sondeAge || { depuis: null, lignes: {} };
  const c = E.compteurs || {};
  const lig = (nom, a) => ({ nom, n: a ? a.n : 0,
    partMontes: a && a.n ? Math.round(a.montes / a.n * 100) : null,
    partEffondres: a && a.n ? Math.round(a.effondres / a.n * 100) : null,
    moyenne: a && a.n ? Math.round(a.s / a.n * 10) / 10 : null,
    nStrat: a ? a.nStrat || 0 : 0, strat: a && a.nStrat ? Math.round(a.strat / a.nStrat * 10) / 10 : null });
  const cleLigne = 'scout · ' + bandeAge(0);
  return { depuis: S.depuis, sondes: c.dexSondeAge || 0, parTour: DEX_SONDE_AGE_PAR_TOUR,
    lignes: Object.keys(SONDE_AGE_LIGNES).map((k) => lig(SONDE_AGE_LIGNES[k], S.lignes[k])),
    ligneEntiere: lig(cleLigne, (E.audit || {})[cleLigne]), reference: lig('achete ou retenu', (E.audit || {})['achete ou retenu']) };
}

/* ==========================================================================
 * SONDE SNIPE : LE TEST DE VENTE SUR LES CANDIDATS JEUNES — MESURE SEULE
 *
 * GoPlus ne connait aucun jeton de moins de AGE_CONNU (20 min) : sous ce seuil
 * le Warden n'a rien a lire et laisse passer sans controle honeypot
 * (`vetoWarden` commence par `if (!g.have) return null`). Le Cobaye, lui, SIMULE
 * la vente sur la piscine (eth_call, `simuleVente`) et NE depend PAS de GoPlus —
 * et il tourne AU JEUNE : c'est l'ancienne borne des 2 h (71 000 blocs, noeud
 * sature) qui le rendait « non testable » (33 sur 34), pas l'age jeune (voir
 * « QUINZE MINUTES »).
 *
 * Sur un candidat « too young: under 10 min » qui a deja une piscine et un prix
 * (la cible snipe reelle), APRES le verdict — qui ne change pas —, on joue le
 * test de vente et on classe : vendable / piege (on entre, on ne sort pas) / non
 * testable (aucune cotation). La mesure vit a cote, dans `E.sondeSnipe`, jugee
 * comme l'audit (montees >= +20, effondrements <= -30, strategie rejouee), pour
 * repondre a UNE question avant d'y risquer un centime : le strat net du bord
 * jeune, une fois les pieges exclus (la ligne « vendable »), tient-il au-dessus
 * de la reference ? Aucun achat, aucun miroir : sans `ouvre`, aucun signal.
 * SONDE_SNIPE=observe l'allume (defaut off). */
function capteSnipe() {
  const v = String((process.env.SONDE_SNIPE == null ? '' : process.env.SONDE_SNIPE)).trim().toLowerCase();
  return v === 'observe' ? 'observe' : 'off';
}
const SONDE_SNIPE_PAR_TOUR = Math.max(0, Math.min(3, Math.round(nEnv('SONDE_SNIPE_PAR_TOUR', 2))));
const SONDE_SNIPE_LIGNES = {
  vendable: 'sell simulated OK',
  piege: 'in but not out (honeypot/trap)',
  nonTestable: 'exit not testable (no quotable pool)',
};
/* Le test de vente, pose sur un jeton refuse pour son age : si le scout a coupe
   avant le Whale, `t.chaine` n'a pas ete lu — on le lit ici, comme `epreuveDeSortie`,
   puis on simule la vente. `simuleVente` ne vend rien : c'est un eth_call. */
async function epreuveSnipe(t) {
  compte('snipeSonde');
  t.chaine = t.chaine || await lisChaine(t.addr, t.minutes, t.pool);
  const e = await simuleVente(t);
  const v = (!e || !e.teste) ? 'nonTestable' : (e.passe ? 'vendable' : 'piege');
  compte('snipeSonde_' + v);
  return v;
}
function ligneSondeSnipe(v) {
  if (!E.sondeSnipe || typeof E.sondeSnipe !== 'object') E.sondeSnipe = { depuis: Date.now(), lignes: {} };
  return E.sondeSnipe.lignes[v] || (E.sondeSnipe.lignes[v] = { n: 0, s: 0, montes: 0, effondres: 0, nStrat: 0, strat: 0 });
}
function noteSondeSnipe(o, r) {
  if (!o || !SONDE_SNIPE_LIGNES[o.snipe]) return;
  const a = ligneSondeSnipe(o.snipe);
  a.n++; a.s += r;
  if (r >= 20) a.montes++;
  if (r <= -30) a.effondres++;
}
function noteSondeSnipeStrat(o, rs) {
  if (!o || !SONDE_SNIPE_LIGNES[o.snipe]) return;
  const a = ligneSondeSnipe(o.snipe);
  a.nStrat++; a.strat += rs;
}
/** Ce que la page montre : chaque classe (vendable / piege / non testable) et la
 *  reference, pour lire le net du bord jeune une fois les pieges exclus. */
function sondeSnipeBilan() {
  const S = E.sondeSnipe || { depuis: null, lignes: {} };
  const c = E.compteurs || {};
  const lig = (nom, a) => ({ nom, n: a ? a.n : 0,
    partMontes: a && a.n ? Math.round(a.montes / a.n * 100) : null,
    partEffondres: a && a.n ? Math.round(a.effondres / a.n * 100) : null,
    moyenne: a && a.n ? Math.round(a.s / a.n * 10) / 10 : null,
    nStrat: a ? a.nStrat || 0 : 0, strat: a && a.nStrat ? Math.round(a.strat / a.nStrat * 10) / 10 : null });
  return { depuis: S.depuis, sondes: c.snipeSonde || 0, parTour: SONDE_SNIPE_PAR_TOUR, mode: capteSnipe(),
    lignes: Object.keys(SONDE_SNIPE_LIGNES).map((k) => lig(SONDE_SNIPE_LIGNES[k], S.lignes[k])),
    reference: lig('achete ou retenu', (E.audit || {})['achete ou retenu']) };
}

/* ---- ET CE QU'ILS DEVIENNENT ENSUITE ----
 * « D'abord, compter combien de ces jetons ont ete repris plus tard, puis
 * achetes : la reponse est peut-etre deja la » (rapport du 27/09). Par jeton
 * distinct, depuis la mise en service de ce compteur : refuses « not indexed »,
 * repris par la surveillance (et a quel age), le verdict de cette reprise, et
 * achetes plus tard par n'importe quel chemin. */
function suitLesNonIndexes(t, refus, ouvert) {
  const c = E.connus[t.addr];
  if (!c) return;
  if (!E.nonIndexe || typeof E.nonIndexe !== 'object')
    E.nonIndexe = { depuis: Date.now(), jetons: 0, repris: 0, ageRepris: 0, achetes: 0, refusApres: {} };
  const N = E.nonIndexe;
  if (c.nonIndexe) {
    if (t.origine === 'surveillance' && !c.nonIndexeRepris) {
      c.nonIndexeRepris = Date.now();
      N.repris++;
      N.ageRepris += Math.round(t.minutes || 0);
      const f = refus ? familleRefus(refus) : 'bought';
      N.refusApres[f] = (N.refusApres[f] || 0) + 1;
    }
    if (ouvert && !c.nonIndexeAchete) { c.nonIndexeAchete = Date.now(); N.achetes++; }
  } else if (refus && familleRefus(refus) === NON_INDEXE) {
    c.nonIndexe = Date.now();
    N.jetons++;
  }
}
function nonIndexeBilan() {
  const N = E.nonIndexe;
  const c = E.compteurs || {};
  return { depuis: N ? N.depuis : null, jetons: N ? N.jetons : 0, repris: N ? N.repris : 0,
           ageMoyenRepris: N && N.repris ? Math.round(N.ageRepris / N.repris) : null,
           achetes: N ? N.achetes : 0, refusApres: N ? Object.assign({}, N.refusApres) : {},
           sondes: c.dexSonde || 0,
           sonde: { connu3: c.dexSonde_connu3 || 0, connuMoins: c.dexSonde_connuMoins || 0, inconnu: c.dexSonde_inconnu || 0 },
           parTour: DEX_SONDE_PAR_TOUR };
}

/* ==========================================================================
 * L'ESSAI DES JEUNES : UN JEUNE JETON PAR HEURE, AVEC UN SEUL LIEN (27/09/2026)
 *
 * Audit du 27/09 (en direct) : « scout · too young: under 10 min » n=223, 64 %
 * de montees, strategie rejouee +24 % (219 rejeux) ; « oracle · not indexed by
 * DexScreener yet: known, under 3 links » n=37, 51 %, +22,2 % (22 rejeux) —
 * contre « achete ou retenu » 26 % et +4,3 %. Sous 10 min, la colonie ne
 * consulte pas DexScreener (`peutRepondre`) et l'Oracle refuse tout ; et la
 * sonde du matin trouvait ces jetons connus avec moins de 3 liens, 86 sur 86.
 * La regle des 3 liens a ete mesuree sur des jetons etablis (1-2 liens : 107
 * trades a -3,4 %) ; pour les jeunes, les rejeux disent l'inverse, mais sur 22.
 *
 * Decision du proprietaire, meme jour : essayer, EN DIRECT AVEC LE MIROIR (pas
 * en papier seulement, comme propose). Donc, au plus un par heure : quand
 * l'Oracle refuse un jeune « pas encore indexe », DexScreener est lu pour de
 * vrai ; s'il connait le jeton ET qu'il a au moins UN lien public, l'Oracle le
 * rejuge avec un lien au lieu de trois. « no public presence at all » reste un
 * refus (4 % de montees, 1 537 obs : la regle la plus protectrice mesuree).
 * Tout le reste s'applique comme a tous : note, Cobaye (aller-retour, « aucune
 * place »), plafonds de mise ; le miroir suit comme pour tout achat.
 *
 * Chaque achat porte `exploration: 'jeune'` jusque dans le carnet
 * (`carnetBilan().parExploration`) : c'est cette ligne qui dira, a 100 trades,
 * si l'essai paie. JEUNES_ESSAI=0 l'arrete ; JEUNES_ESPACE_MIN (60) l'espace. */
const JEUNES_LIENS_MIN = 1;
const jeunesActif = () => process.env.JEUNES_ESSAI !== '0';
const jeunesEspaceMs = () => Math.max(1, nEnv('JEUNES_ESPACE_MIN', 60)) * 60e3;
async function essaieJeune(t) {
  if (!jeunesActif()) return false;
  if (Date.now() - (E.jeuneDernier || 0) < jeunesEspaceMs()) return false;
  compte('jeuneTente');
  let d = null;
  try { d = await lisDex(t.addr, { sansCache: true }); } catch (e) { d = null; }
  if (!d || !d.vu) { compte('jeuneInconnu'); return false; }
  if (typesDeLiens(d) < JEUNES_LIENS_MIN) { compte('jeuneSansLien'); return false; }
  t.dex = d;
  if (t.saute) delete t.saute.dex;
  t.essaiJeune = true;
  const r = vetoOracle(t);
  if (r) { t.essaiJeune = false; compte('jeuneOracle'); return false; }
  compte('jeunePasse');
  return true;
}
async function assure(t, besoins) {
  for (const b of besoins) {
    if (t.lu[b]) continue;
    const trop = peutRepondre(b, t);
    if (trop) {
      /* On marque comme « vu » pour ne pas y revenir dans le meme tour, et on
         retient la raison : le trait vaudra « inconnu », ce qui est vrai. */
      t.lu[b] = true;
      (t.saute || (t.saute = {}))[b] = trop;
      compte('appelsEconomises');
      continue;
    }
    t.lu[b] = true;
    if (b === 'goplus') { await lisGoplus(t); t.appels++; }
    else if (b === 'octets') {
      /* GoPlus a repondu : il dit deja mint, pause, liste noire et frais
         modifiables — pas d appel de plus pour relire ce qu on sait. */
      if (t.g && t.g.have) t.octets = { vu: true, deGoplus: true, mint: !!t.g.mintable, liste: !!t.g.liste, pause: !!t.g.pausable, frais: !!t.g.slipMod };
      else { t.octets = await lisCode(t); t.appels++; }
    }
    else if (b === 'chaine') { t.chaine = await lisChaine(t.addr, t.minutes, t.pool); t.appels++; }
    else if (b === 'trades') { t.trades = await lisTrades(t.pool); t.appels++; }
    else if (b === 'ohlcv') { const o = await lisOhlcv(t.pool); t.vola = o.vola; t.appels++; }
    else if (b === 'dex') {
      if (!t.dex) { t.dex = await lisDex(t.addr); t.appels++; }
      t.ecart = (t.dex.vu && t.dex.prix > 0 && t.prix > 0)
        ? Math.abs(t.dex.prix - t.prix) / t.prix * 100 : null;
    }
  }
}

/* ---- LES TROIS FLUX, FONDUS EN UNE SEULE LISTE ----
 * Ils ne ramenent pas la meme population, et c'est le but. Un jeton trouve par
 * deux flux garde le premier qui l'a vu : `origine` est un trait que la
 * colonie apprend, il ne doit pas changer selon l'ordre de lecture. */
/* ==========================================================================
 * LA SURVEILLANCE RAMENE, ELLE NE SE CONTENTE PLUS DE REGARDER
 *
 * La case existait ; rien ne l'ouvrait. Un jeton refuse a deux minutes pour
 * « pas encore verifiable sur DexScreener » y entrait, s'y affichait — et ne
 * revenait JAMAIS, parce que le seul chemin vers le pipeline etait le flux des
 * nouveaux pools, ou il ne figure plus cinq minutes plus tard. La colonie
 * lisait donc toujours la meme tranche : releve sur elle apres treize heures,
 * « 0-5 min : 19 jetons · 5-20 min : 0 · 20-60 min : 1 · 1-6 h : 0 ».
 *
 * Or c'est precisement la tranche ou ses propres regles sont impossibles a
 * satisfaire. A deux minutes DexScreener n'a rien indexe, donc la regle des
 * reseaux refuse tout ; les blocs ne montrent qu'un porteur, donc le Whale
 * refuse tout. Sur le tour releve : vingt candidats, vingt refus. Et le seul
 * jeton mur du lot — 31 minutes, 599 000 $ de capitalisation, 70 000 $ de
 * piscine — arrivait par un autre flux.
 *
 * Ce que dit l'audit de la meme colonie, dans le meme temps : « achete ou
 * retenu » rend -38,9 % en moyenne, tandis que « note trop basse » rend
 * +93 % et « pas encore verifiable sur DexScreener » +51 % et +77 %. Les
 * echantillons sont petits, mais le signe est le meme dans les trois cases :
 * on achete le mauvais tiers et on ecarte le bon.
 *
 * On rouvre donc la case. Un jeton qui avait FROLE le seuil et qui a ete
 * refuse sur un ETAT est redemande a son adresse une fois qu'il a eu le temps
 * d'exister — c'est un appel a DexScreener, celui-la meme qui manquait la
 * premiere fois. Il revient alors avec son age, sa piscine et ses reseaux, et
 * repasse devant les memes gardes, qui cette fois ont de quoi juger.
 * ======================================================================== */
const REPRISE_APRES_MIN = 12;    /* laisser a l'indexation le temps d'exister */
const REPRISE_ESPACE_MIN = 20;   /* et ne pas le redemander a chaque tour */
const REPRISE_PAR_TOUR = 5;

async function reprises(dejaVu) {
  const now = Date.now(), cand = [];
  for (const addr in E.connus) {
    const c = E.connus[addr];
    if (c.permanent || dejaVu.has(addr)) continue;
    if (!c.verdict) continue;                       /* jamais refuse : rien a reprendre */
    if (!achetable(c)) continue;                    /* cote en GLD : on ne le relira pas pour rien */
    /* Un refus « trop jeune » ne dit rien du jeton : il dit l'heure. Exiger en
       plus une note serait juger sur ce qu'on a lu a deux minutes, c'est-a-dire
       presque rien — et la regle d'age n'aurait alors ecarte que du silence. */
    const pourLAge = REFUS_AGE.test(c.verdict);
    if (!pourLAge && !(c.meilleure >= SEUIL - 20)) continue;
    const age = now - (c.ne || now);
    /* Celui qu'on attend pour son age revient quand il l'a, pas avant. */
    const attendu = pourLAge ? Math.max(REPRISE_APRES_MIN, planchers().ageMin) : REPRISE_APRES_MIN;
    if (age < attendu * 60000) continue;
    if (age > AGE_MAX_MIN * 60000) continue;        /* passe six heures, ce n'est plus du neuf */
    if (now - (c.repris || 0) < REPRISE_ESPACE_MIN * 60000) continue;
    cand.push({ addr, c });
  }
  /* ---- JAMAIS RELU D'ABORD, PUIS LES MEILLEURES NOTES ----
   * Releve du 27 septembre 2026, 11 h UTC : 44 jetons refuses « not indexed
   * by DexScreener yet » depuis 08:23, ZERO repris (nonIndexe.repris = 0).
   * Le budget etait plein : 1 577 reprises en 317 tours (4,97 pour 5), et
   * les 12 jetons de la surveillance avaient TOUS « meilleure » = 100 — la
   * note plafonne, le tri par note ne departageait plus rien, et a egalite
   * l'ordre d'insertion de `E.connus` faisait repasser les plus vieux (jusqu'a
   * six heures, toutes les 20 min). Le jeune mis de cote pour l'heure, jamais
   * relu avec DexScreener, n'arrivait jamais en tete.
   * Donc : celui qui n'a jamais ete repris passe avant celui qui l'a deja ete,
   * puis la note, puis le plus longtemps sans relecture. Meme budget, memes
   * gardes, aucun seuil touche : c'est l'ordre de la file, pas la porte. */
  cand.sort((a, b) => (!a.c.repris === !b.c.repris ? 0 : (!a.c.repris ? -1 : 1))
    || (b.c.meilleure || 0) - (a.c.meilleure || 0)
    || (a.c.repris || 0) - (b.c.repris || 0));
  const out = [];
  for (const x of cand.slice(0, REPRISE_PAR_TOUR)) {
    x.c.repris = now;
    const t = await jetonDepuisDex(x.addr, 'surveillance');
    if (t && t.prix > 0) out.push(t);
    else compte('repriseMuette');
    await dors(250);
  }
  if (out.length) compte('reprises', out.length);
  return out;
}

/* ==========================================================================
 * ON N'APPREND PAS QUE DES SURVIVANTS
 *
 * « Tu as recolte beaucoup de donnees a present. »
 *
 * Beaucoup, oui — et presque toutes du meme cote. Releve sur la colonie apres
 * soixante et une heures : 598 ombres jugees, 1 099 en attente ; et ce que
 * les agents en ont retenu : « trouve par pools » +49,8 %, « ne de <10 min »
 * +48 %, « achats massifs » +56 %, « pool 1-5k » +38 %. Pendant le meme
 * temps, les positions REELLES : 21 gagnantes sur 77, et les vingt dernieres
 * a -3 % de mediane. Les ombres disaient que tout monte ; la caisse disait le
 * contraire. L'une des deux mesures etait fausse, et c'etait celle dont tout
 * le monde apprenait.
 *
 * Voici pourquoi. Une ombre n'est jugee que si le jeton REPASSE dans un flux
 * avec un prix a l'echeance — trente minutes, plus ou moins quinze. Or le flux
 * des nouveaux pools fait soixante pools, soit dix a vingt minutes de cette
 * chaine : a trente minutes, un jeton n'y est plus. Il n'y revient que par
 * les profils, les pousses, ou la surveillance — c'est-a-dire s'il vit encore
 * et si quelqu'un s'en occupe. Un jeton vide a la vingtieme minute ne repasse
 * nulle part : il n'est jamais juge, et sa chute n'entre dans aucune case.
 * On ne mesurait que ceux qui avaient tenu. C'est le biais du survivant, mot
 * pour mot, et il contaminait tout ce qui en decoule : le fond de +25 dans
 * chaque case (voir `apprendBase`), les courbes par trait qui votaient pour
 * tenir longtemps — puisque seuls les survivants avaient un prix a 60 et 120
 * minutes —, et l'audit des refus, ou les regles dont les refuses sont relus
 * par la surveillance paraissaient proteger, quand elles etaient seulement
 * mieux mesurees.
 *
 * ---- CE QU'ON FAIT ----
 *
 * A chaque tour, les ombres dont une echeance est OUVERTE et que les flux ne
 * cotent pas sont relues a leur adresse — la meme lecture que le prix de
 * secours des positions. Six par tour au plus, l'echeance de reference
 * d'abord, puis celles qui vont expirer. Le cache est vide avant : un prix
 * d'il y a dix minutes n'est pas le prix a l'echeance. Un jeton que
 * DexScreener ne connait pas reste non juge, et il est compte comme tel — on
 * ne fabrique toujours pas de resultat ; on va simplement chercher ceux qui
 * existent au lieu d'attendre qu'ils passent.
 *
 * Seules les echeances a partir de la reference sont relues : a cinq et
 * quinze minutes, le jeton est encore dans le flux, et le relire serait payer
 * un appel pour un prix qu'on a.
 * ======================================================================== */
const OMBRES_SECOURS_PAR_TOUR = 6;
/* Une piscine, par son identifiant, telle que GeckoTerminal la voit : le prix
   du jeton de base et la reserve. `absente` quand il ne la connait plus. */
async function lisPiscine(pool) {
  try {
    const j = await jsonGT('/pools/' + pool);
    const a = ((j || {}).data || {}).attributes || {};
    /* `null` quand la reserve n'est PAS servie, zero quand elle l'est et vaut
       zero : les deux se ressemblent une fois passes par `nn`, et confondre
       « pas lu » avec « piscine vide » ferait inventer une perte. */
    return { prix: nn(a.base_token_price_usd),
             /* le prix en ETH (devise native de la chaine), pour le comparer au devis d'achat */
             natif: nn(a.base_token_price_native_currency),
             liq: (a.reserve_in_usd === undefined || a.reserve_in_usd === null) ? null : nn(a.reserve_in_usd) };
  } catch (e) {
    if (/^404$/.test(String(e.message || ''))) return { prix: 0, liq: 0, absente: true };
    return null;
  }
}
async function secoursOmbres(marche) {
  /* Sans ombre, il peut rester des suites dues : on ne s arrete pas avant de
     les avoir regardees. Mesure au banc : une suite de coupe jamais jugee,
     parce que la position avait ete ouverte a la main dans un etat sans ombre. */
  const ombres = Array.isArray(E.ombres) ? E.ombres : [];
  const suites = Array.isArray(E.suites) ? E.suites : [];
  if (!ombres.length && !suites.length) return 0;
  const now = Date.now();
  const dues = [];
  for (const o of ombres) {
    const deja = marche[o.adr];
    if (deja && deja.prix > 0) continue;
    const age = (now - o.t) / 60000;
    for (const h of HORIZONS) {
      if (h < HORIZON_REF) continue;
      if (o.jalons && o.jalons[h] !== undefined) continue;
      if (!jalonValable(h, age)) continue;
      dues.push({ o, ref: h === HORIZON_REF ? 0 : 1, reste: h + Math.max(5, h * 0.5) - age });
      break;
    }
  }
  /* ---- ET LES SUITES DUES, QUE LES FLUX NE COTENT PLUS ----
   * Une position coupee sur un effondrement est sortie des flux : sa suite
   * attendait quatre heures un prix qui ne venait jamais, puis tombait. */
  for (const su of suites) {
    if (now < su.echeance) continue;
    const deja = marche[su.adr];
    if (deja && deja.prix > 0) continue;
    dues.push({ o: su, ref: 0, reste: 0 });
  }
  if (!dues.length) return 0;
  dues.sort((a, b) => a.ref - b.ref || a.reste - b.reste);
  let n = 0;
  for (const d of dues.slice(0, OMBRES_SECOURS_PAR_TOUR)) {
    delete CACHE.dex[d.o.adr];
    const x = await lisDex(d.o.adr);
    if (x && x.vu && x.prix > 0) {
      marche[d.o.adr] = { prix: x.prix, liq: (typeof x.liq === 'number') ? x.liq : null };
      posePrix(d.o.adr, x.prix);
      d.o.muets = 0;
      n++;
      continue;
    }
    /* ---- LA PISCINE ELLE-MEME, QUAND DEXSCREENER SE TAIT ----
     * Releve du 8 septembre, apres sept jours : 13 876 relectures muettes
     * contre 5 100 ombres jugees, et ZERO « disparue ». La regle du dessous
     * ne juge effondre qu'un jeton que DexScreener CONNAISSAIT — or les
     * jetons ecartes par le Scout ne font jamais lire DexScreener. Leur
     * silence ne valait donc rien, et seuls les survivants apprenaient aux
     * agents : « not from a launchpad » rendait +45 quand « pons graduate »
     * rendait -7 — les gradues pons sont indexes, donc juges, chutes
     * comprises ; les autres ne l'etaient que quand ils montaient.
     * La piscine par laquelle le jeton est entre, elle, est connue de
     * GeckoTerminal tant qu'elle existe : on lui demande son prix. Un prix
     * bas est un jugement vrai ; une piscine que GeckoTerminal ne connait
     * plus, deux fois de suite, en est un aussi. */
    if (d.o.pool) {
      const g = await lisPiscine(d.o.pool);
      if (g && g.prix > 0) {
        marche[d.o.adr] = { prix: g.prix, liq: g.liq || 0 };
        posePrix(d.o.adr, g.prix);
        d.o.muets = 0;
        n++; compte('ombresParPiscine');
        await dors(250);
        continue;
      }
      if (g && g.absente) d.o.absente = (d.o.absente || 0) + 1;
    }
    compte('ombreMuette');
    /* Un silence de plus, sur CETTE ombre : c'est `regleLesOmbres` qui en
       tire quelque chose. */
    d.o.muets = (d.o.muets || 0) + 1;
    await dors(250);
  }
  if (n) compte('ombresDeSecours', n);
  return n;
}

/* ==========================================================================
 * LE CATALOGUE PONS
 *
 * Un seul appel HTTP toutes les cinq minutes : la liste publique des
 * graduations, avec le lanceur, l'heure de lancement, l'heure de graduation
 * et l'achat initial du lanceur. On en garde les jetons de moins de deux
 * jours, et pour chaque lanceur son compte de graduations — c'est son
 * histoire, et c'est elle qui fait un trait. Un catalogue muet ne casse rien :
 * le dernier lu reste, et le service le dit.
 * ======================================================================== */
const PONS_URL = 'https://www.ponsfamily.com/api/pons-launches/graduations?catalog=1&v=12';
const PONS_TTL = 5 * 60e3;
const PONS_GARDE_MS = 48 * 3600e3;
const PONS_PAR_TOUR = 6;
/* ---- UNE SOURCE QUI REND MOINS QUE LE FOND PREND MOINS DE PLACE ----
 * Releve du 8 septembre, apres sept jours : « trouve par pons » rendait
 * -8 % a trente minutes sur 1 210 ombres, « trouve par pools » +35 % sur
 * 1 849. Six places par tour allaient a la source qui rend le moins, sur
 * vingt. La part d'une source suit donc sa case apprise contre le fond :
 * dix points sous le fond, un tiers des places ; dix points au-dessus, le
 * double. Jamais zero — une source qu'on ne lit plus ne peut plus
 * remonter — et seulement quand la case est mesuree (cent observations). */
const POUSSE_MIN_OBS = 100;
function poussesPour(source, defaut) {
  const c = memLit('scout', 'origine', 'trouve par ' + source);
  const fond = E.base ? fane(E.base) : null;
  if (!c || !(c.n >= POUSSE_MIN_OBS) || !fond || !(fond.n >= BASE_MIN_OBS)) return defaut;
  const ecart = c.s / c.n - fond.s / fond.n;
  if (ecart <= -10) return Math.max(1, Math.round(defaut / 3));
  if (ecart >= 10) return Math.min(defaut * 2, Math.floor(EXAMENS_TOUR / 2));
  return defaut;
}
async function lisPons() {
  if (!E.pons) E.pons = { jetons: {}, deployeurs: {}, lu: 0 };
  if (Date.now() - (E.pons.lu || 0) < PONS_TTL) return E.pons;
  if (sourceEndormie('pons')) return E.pons;
  let liste;
  try { liste = await json(PONS_URL); noteService('pons', true); }
  catch (e) { noteService('pons', false, e.message); return E.pons; }
  if (!Array.isArray(liste)) { noteService('pons', false, 'not a list'); return E.pons; }
  const now = Date.now();
  const deployeurs = {};
  const jetons = {};
  for (const x of liste) {
    const adr = String(x.token || '').toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(adr)) continue;
    const dep = String(x.deployer || '').toLowerCase();
    if (dep) deployeurs[dep] = (deployeurs[dep] || 0) + 1;
    const gradue = x.graduatedAt ? Date.parse(x.graduatedAt) : null;
    const lance = x.launchedAt ? Date.parse(x.launchedAt) : null;
    if (!gradue || now - gradue > PONS_GARDE_MS) continue;
    jetons[adr] = { sym: String(x.symbol || '').slice(0, 12), deployeur: dep, lance, gradue,
                    initialBuy: Number(x.initialBuyWei || 0) / 1e18, seuil: Number(x.graduationThresholdEth) || null,
                    mc: Number(x.realMcapUsd || x.marketCapUsd) || 0 };
  }
  for (const adr in jetons) jetons[adr].depGradues = deployeurs[jetons[adr].deployeur] || 1;
  E.pons = { jetons, deployeurs, lu: now, total: liste.length };
  return E.pons;
}
/* Ce que pons sait d'un jeton, accroche au jeton : les traits le lisent la. */
function annotePons(t) {
  const p = E.pons && E.pons.jetons && E.pons.jetons[t.addr];
  if (p) t.pons = p;
  return t;
}

/* ==========================================================================
 * SECRETPAD ET HOOD.FUN
 *
 * Voir la note au-dessus du trait `pad` : ce qui a ete mesure avant d'ecrire.
 *
 * Secretpad n'a pas d'API. Son lanceur emet un evenement par jeton pose sur
 * Uniswap v4 ; on lit les blocs depuis le dernier lu, par tranches que le
 * noeud accepte, et pour chaque lancement on demande QUI a envoye la
 * transaction — c'est le lanceur, et son compte de lancements fait une case.
 * Six lanceurs par tour au plus : 258 lancements par jour, c'est un appel
 * tous les deux tours, pas un budget.
 *
 * hood.fun publie un tableau (quatre cents kilooctets) sans date de
 * graduation : on retient l'etat de chaque jeton, et c'est le PASSAGE de
 * « sur la courbe » a « migre » qui date la graduation. Un jeton deja migre a
 * la premiere lecture n'est pas date, donc pas pousse : on ne devine pas.
 * ======================================================================== */
const SECRETPAD_LANCEUR = '0x0000ffffbe8efe702c8703ae3477ff5de3d319c0';
const SUJET_SECRETPAD_LANCE = '0x2e2b3f61b70d2d131b2a807371103cc98d51adcaa5e9a8f9c32658ad8426e74e';
const SECRETPAD_PLAGE_MAX = 3000;         /* blocs par lecture : cinq minutes de chaine, leger pour le noeud */
const SECRETPAD_LECTURES_TOUR = 3;        /* tranches par tour : un retard se rattrape, sans avaler le tour */
const SECRETPAD_CREATEURS_TOUR = 6;
const PADS_GARDE_MS = 48 * 3600e3;
const PADS_PAR_TOUR = 3;
const HOOD_URL = 'https://hood.fun/api/board';
const HOOD_TTL = 15 * 60e3;
function padsEtat() {
  if (!E.pads || typeof E.pads !== 'object') E.pads = {};
  if (!E.pads.secretpad) E.pads.secretpad = { jetons: {}, createurs: {}, bloc: 0, lu: 0 };
  if (!E.pads.hood) E.pads.hood = { jetons: {}, createurs: {}, courbe: {}, lu: 0 };
  return E.pads;
}
async function lisSecretpad() {
  const S = padsEtat().secretpad;
  const now = Date.now();
  try {
    /* Le bloc courant que le tour lit de toute facon : pas un appel de plus
       quand un jeton vient d etre lu. */
    const bloc = await blocCourant();
    if (!(bloc > 0)) throw new Error('no block number');
    /* La plus large tranche qu'un noeud vivant accepte, bornee. */
    const vivants = noeuds().filter((n) => !noeudMort(n) && !(n.sansMethode && n.sansMethode.eth_getLogs));
    /* Le plus capable des vivants, borne : la demande part vers celui qui
       peut la servir. Prendre le MOINS capable — c'etait le cas — aurait fait
       des tranches de dix blocs le jour ou Alchemy a dit sa limite. */
    const plage = Math.max(1, Math.min(SECRETPAD_PLAGE_MAX, Math.max(0, ...vivants.map((n) => n.plageLogs || 0))));
    let de = S.bloc > 0 ? S.bloc + 1 : Math.max(0, bloc - plage + 1);
    if (bloc - de + 1 > SECRETPAD_LECTURES_TOUR * plage) de = bloc - SECRETPAD_LECTURES_TOUR * plage + 1;
    let lectures = 0;
    while (de <= bloc && lectures < SECRETPAD_LECTURES_TOUR) {
      const a = Math.min(bloc, de + plage - 1);
      const logs = await rpc('eth_getLogs', [{ address: SECRETPAD_LANCEUR, topics: [SUJET_SECRETPAD_LANCE],
        fromBlock: '0x' + de.toString(16), toBlock: '0x' + a.toString(16) }]);
      for (const l of (logs || [])) {
        const adr = ('0x' + String(l.topics && l.topics[1] || '').slice(26)).toLowerCase();
        if (!/^0x[0-9a-f]{40}$/.test(adr) || S.jetons[adr]) continue;
        const b = parseInt(l.blockNumber, 16);
        S.jetons[adr] = { t: now - Math.max(0, bloc - (b || bloc)) * BLOC_SECONDES * 1000, tx: l.transactionHash || null, createur: null };
      }
      S.bloc = a; de = a + 1; lectures++;
    }
    /* Qui a lance : l'envoyeur de la transaction, quelques-uns par tour. */
    let vus = 0;
    for (const adr of Object.keys(S.jetons).sort((x, y) => S.jetons[y].t - S.jetons[x].t)) {
      const j = S.jetons[adr];
      if (j.createur !== null || !j.tx) continue;
      if (vus >= SECRETPAD_CREATEURS_TOUR) break;
      vus++;
      const tx = await rpc('eth_getTransactionByHash', [j.tx]).catch(() => null);
      const de = tx && tx.from ? String(tx.from).toLowerCase() : '';
      if (!/^0x[0-9a-f]{40}$/.test(de)) { j.tx = null; continue; }   /* illisible : on ne redemande pas */
      j.createur = de;
      S.createurs[de] = (S.createurs[de] || 0) + 1;
    }
    for (const adr in S.jetons) if (now - S.jetons[adr].t > PADS_GARDE_MS) delete S.jetons[adr];
    S.lu = now;
    noteService('secretpad', true);
  } catch (e) { noteService('secretpad', false, e.message); }
  return S;
}
async function lisHood() {
  const H = padsEtat().hood;
  const now = Date.now();
  if (now - (H.lu || 0) < HOOD_TTL) return H;
  if (sourceEndormie('hood')) return H;
  let b;
  try { b = await json(HOOD_URL); } catch (e) { noteService('hood', false, e.message); return H; }
  const liste = b && Array.isArray(b.tokens) ? b.tokens : null;
  if (!liste) { noteService('hood', false, 'no token list'); return H; }
  const createurs = {};
  for (const x of liste) {
    const adr = String(x.address || '').toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(adr)) continue;
    const cr = String(x.creator || '').toLowerCase();
    if (cr) createurs[cr] = (createurs[cr] || 0) + 1;
    const migre = !!(x.curve && x.curve.migrated);
    const avant = H.courbe[adr];
    /* Vu sur la courbe a une lecture, migre a la suivante : c'est la
       graduation, et elle est datee de maintenant. */
    if (avant && !avant.migre && migre && !H.jetons[adr])
      H.jetons[adr] = { sym: String(x.symbol || '').slice(0, 12), createur: cr, gradue: now, t: now };
    H.courbe[adr] = { migre, t: Number(x.timestamp) > 0 ? Number(x.timestamp) * 1000 : now };
  }
  for (const adr in H.courbe) if (now - H.courbe[adr].t > 7 * 864e5) delete H.courbe[adr];
  for (const adr in H.jetons) if (now - H.jetons[adr].t > PADS_GARDE_MS) delete H.jetons[adr];
  H.createurs = createurs; H.lu = now; H.total = liste.length;
  noteService('hood', true);
  return H;
}
/* Ce qu'un launchpad sait d'un jeton, accroche au jeton. */
function annotePads(t) {
  const P = padsEtat();
  const sp = P.secretpad.jetons[t.addr];
  if (sp) t.pad = { nom: 'secretpad', createur: sp.createur, lances: sp.createur ? (P.secretpad.createurs[sp.createur] || 1) : null, t: sp.t };
  const h = P.hood.jetons[t.addr];
  if (h) t.pad = { nom: 'hood.fun', hood: true, createur: h.createur, lances: h.createur ? (P.hood.createurs[h.createur] || 1) : null, t: h.gradue };
  return t;
}
/* Les nouveaux venus des launchpads, quelques-uns par tour, s'ils ne sont
   pas deja dans le tour par un flux. */
async function poussePads(parAdresse) {
  const P = padsEtat();
  const now = Date.now();
  const frais = [];
  for (const a in P.hood.jetons) if (now - P.hood.jetons[a].gradue <= AGE_MAX_MIN * 60000) frais.push({ a, t: P.hood.jetons[a].gradue, o: 'hood' });
  for (const a in P.secretpad.jetons) if (now - P.secretpad.jetons[a].t <= AGE_MAX_MIN * 60000) frais.push({ a, t: P.secretpad.jetons[a].t, o: 'secretpad' });
  frais.sort((x, y) => y.t - x.t);
  const pris = {};
  for (const f of frais) {
    if (parAdresse.has(f.a)) continue;
    if ((pris[f.o] || 0) >= poussesPour(f.o, PADS_PAR_TOUR)) continue;
    const c = E.connus[f.a];
    if (c && c.permanent) continue;
    if (c && now - (c.dernier || 0) < SURV_MIN_MS) continue;
    const t = await jetonDepuisDex(f.a, f.o);
    pris[f.o] = (pris[f.o] || 0) + 1; compte('pousse_' + f.o);
    if (t && t.prix > 0) parAdresse.set(f.a, t);
    await dors(250);
  }
}

const TG_PAR_TOUR = 6;   /* comme un flux DexScreener : le canal ne monopolise pas le budget */

/* ==========================================================================
 * LES CONTRATS SOUMIS PAR LES JOUEURS (28 septembre 2026)
 *
 * « Sur le scanner, quand on met un contrat a la main, ce serait cool de
 *   pouvoir le soumettre a la colonie. »
 *
 * Une source de plus, comme Telegram : elle PROPOSE, la colonie juge avec
 * ses regles, sans passe-droit — ni achat force, ni plancher desserre, ni
 * exception a « rien de vieux n'entre ». Le trait `origine = 'soumis'` dira
 * ce que valent les jetons des joueurs, a l'audit, au lieu qu'on en decide.
 * Bornes : SOUMIS_PAR_TOUR (3) lus par tour — les flux gardent le budget ;
 * SOUMIS_FILE_MAX (20) en attente ; SOUMIS_PAR_JOUR (5) par portefeuille
 * connecte et par jour UTC (le proprietaire : sans limite). L'adresse du
 * joueur est celle de sa session (server.js, ws.addr), jamais un champ.
 * ======================================================================== */
const SOUMIS_PAR_TOUR = 3, SOUMIS_FILE_MAX = 20, SOUMIS_PAR_JOUR = 5;
/* ---- UN SOUMIS QUE LE BUDGET N'A PAS ATTEINT REVIENT ----
 * Trouve par le banc le 28/09 : lus APRES les flux, les soumis sont en queue
 * du tour ; quand les places payantes (EXAMENS_TOUR) ou le budget d'appels
 * sont epuises avant eux, ils etaient lus, jamais examines — et perdus, le
 * joueur lisant « not examined this round » pour toujours. Un soumis jeune,
 * assez liquide, et absent des examines du tour revient donc en file, au plus
 * SOUMIS_ESSAIS fois ; des le deuxieme essai il passe EN TETE du tour. Au plus
 * SOUMIS_PAR_TOUR (3) a la fois : les flux gardent le reste des places. */
const SOUMIS_ESSAIS = 3;
const SOUMIS = { file: [], vus: new Map(), parQui: new Map(), duTour: [] };
function soumets(adr, qui, sansLimite) {
  const a = String(adr || '').trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(a)) return { ok: false, raison: 'a token address is 0x followed by 40 hex characters' };
  const q = String(qui || '').toLowerCase();
  const deja = SOUMIS.vus.get(a);
  if (deja && (deja.etat === 'en file' || Date.now() - deja.t < 30 * 60e3)) return { ok: true, deja: true, soumission: etatSoumission(deja) };
  const c = E.connus[a];
  if (c && c.permanent) return { ok: false, raison: 'the colony already rejected this token for good' + (c.raison ? ' (' + String(c.raison).slice(0, 80) + ')' : '') };
  const jour = new Date().toISOString().slice(0, 10);
  const n = SOUMIS.parQui.get(q);
  const compteJour = n && n.jour === jour ? n.n : 0;
  if (!sansLimite && compteJour >= SOUMIS_PAR_JOUR) return { ok: false, raison: SOUMIS_PAR_JOUR + ' submissions a day per wallet - come back tomorrow' };
  if (SOUMIS.file.length >= SOUMIS_FILE_MAX) return { ok: false, raison: 'the queue is full (' + SOUMIS_FILE_MAX + ' tokens) - try again in a few minutes' };
  SOUMIS.parQui.set(q, { jour, n: compteJour + 1 });
  const v = { adr: a, qui: q, t: Date.now(), etat: 'en file' };
  SOUMIS.vus.set(a, v);
  SOUMIS.file.push(v);
  for (const [k, x] of SOUMIS.vus) if (x.etat !== 'en file' && Date.now() - x.t > 24 * 3600e3) SOUMIS.vus.delete(k);
  compte('soumisRecu');
  return { ok: true, soumission: etatSoumission(v), place: SOUMIS.file.length };
}
/** Ce que la colonie a fait d'une soumission, lu au moment ou on le demande (en anglais : la page le montre). */
function etatSoumission(v) {
  const o = { address: v.adr, symbol: v.sym || null, submittedAt: new Date(v.t).toISOString() };
  if (v.etat === 'en file') return Object.assign(o, { status: 'queued', text: 'queued: the colony reads it at its next round' });
  if (v.etat === 'hors robinhood') return Object.assign(o, { status: 'not_found', text: 'no Robinhood Chain pool found on DexScreener' });
  if (v.etat === 'banni') return Object.assign(o, { status: 'rejected', text: 'the colony already rejected this token for good' });
  const pos = E.positions.find((p) => p.adr === v.adr);
  if (pos) return Object.assign(o, { status: 'bought', text: 'bought on paper by the colony' });
  const c = (E.candidats || []).find((x) => x.addr === v.adr);
  if (c) return Object.assign(o, c.refus ? { status: 'refused', text: 'examined and refused: ' + String(c.refus).slice(0, 160) } : { status: 'passed', text: 'examined: passed the checks this round' + (c.score != null ? ' (score ' + c.score + ')' : '') });
  if (v.minutes != null && v.minutes > AGE_MAX_MIN) return Object.assign(o, { status: 'too_old', text: 'read but not examined: its pool is ' + Math.round(v.minutes / 60) + ' h old, the colony only takes tokens under ' + Math.round(AGE_MAX_MIN / 60) + ' h' });
  if (v.liq != null && v.liq < 500) return Object.assign(o, { status: 'too_thin', text: 'read but not examined: pool liquidity $' + Math.round(v.liq) + ', under $500' });
  return Object.assign(o, { status: 'read', text: 'read; not examined this round (the round budget went to other tokens)' });
}
/** Apres les examens du tour : un soumis que le tour n'a pas atteint revient en file (voir SOUMIS_ESSAIS). */
function reprendSoumis(examines) {
  const vus = new Set(examines.map((x) => x.t.addr));
  const l = SOUMIS.duTour; SOUMIS.duTour = [];
  for (const v of l) {
    if (vus.has(v.adr) || v.etat !== 'lu' || (v.essais || 0) >= SOUMIS_ESSAIS) continue;
    if (v.minutes == null || v.minutes > AGE_MAX_MIN || !(v.liq >= 500)) continue;   /* un refus d'entree est definitif */
    v.etat = 'en file';
    SOUMIS.file.unshift(v);
    compte('soumisRepris');
  }
}
function soumissions(qui) {
  const q = String(qui || '').toLowerCase();
  return [...SOUMIS.vus.values()].filter((v) => !q || v.qui === q).sort((a, b) => b.t - a.t).slice(0, 10).map(etatSoumission);
}

/* ==========================================================================
 * LE SIGNAL DU BRIEF (15/10/2026) : UNE SOURCE OBSERVEE, PAS UNE SOURCE D'ACHAT
 *
 * Le proprietaire a ecrit un brief d'analyste : des wallets a suivre (Sniper 1,
 * 0x1ad70bc7, 0xb255c023…) et des regles ACHETER / SURVEILLER / EVITER. Le
 * detecteur smart money (smart_money.js) les applique et nous envoie chaque
 * verdict ACHETER ou SURVEILLER (`signalSmart`). Ses chiffres sont les SIENS
 * (29 % de gagnants pour Sniper 1 sur ~100 jetons, etc.) : aucun n'a ete
 * mesure par cette colonie. Donc, comme `OBS_VIEUX_PAR_TOUR` pour le plafond
 * d'age : on le rend JUGEABLE avant de lui laisser acheter quoi que ce soit.
 *
 * COLONIE_SMART_SIGNAL :
 *   observe (defaut)  chaque verdict laisse une OMBRE A PART (`E.smartSignal`),
 *                     jugee aux memes echeances que les autres (5 a 120 min),
 *                     au meme prix vendable, nette du meme cout de case — et
 *                     RIEN d'autre : le jeton n'entre pas dans le tour, aucune
 *                     ombre de la colonie, aucun trait, aucun agent, aucune
 *                     ligne de `E.audit`, aucune place de secours prise aux
 *                     autres ombres. Ce que la colonie achete ne change pas.
 *   achat             un verdict ACHETER entre AUSSI dans le tour (origine
 *                     « smart »), comme un jeton d'un flux : TOUS les gardes,
 *                     la note, le Banquier, la mise et les sorties habituelles
 *                     s'appliquent. Et seulement si la PORTE est ouverte (voir
 *                     `smartPorte`) — sinon il reste observe, et c'est dit.
 *   off               rien n'est garde.
 *
 * ---- LA PORTE : QUAND « ACHAT » A LE DROIT D'ACHETER ----
 * Il DOIT rester « observe » tant que la ligne « smart signal: buy » n'a pas
 * SMART_ACHAT_MIN_OBS = 100 observations a l'echeance de reference ET ne bat
 * pas la reference « achete ou retenu » : part de montees au-dessus, et
 * strategie rejouee positive. 100, c'est BANCS_ASSEZ (site : rejeux sur ce
 * qu'on aurait achete avant de designer un jeu de regles) et
 * QUOTA_JEUNE_MIN_OBS (une tranche d'age n'ouvre le quota des jeunes qu'a 100
 * rejeux, strategie positive, et au moins autant de montees que la
 * reference) : la meme barre que celle qui ouvre deja des achats ici. REEL_ASSEZ
 * (5) compte des fermetures reelles appariees, pas des observations : trop
 * peu pour juger une source. La porte est dans le code, pas seulement ici.
 *
 * ---- LE PLAN DE SORTIE DU BRIEF, EN OMBRE ----
 * Les sorties de la colonie ne changent pas. Chaque ombre du signal rejoue,
 * sur ses jalons, la sortie en vigueur ET le plan du brief (stop -30 %, ×2
 * vendre 75 %, garder 25 % avec un stop suiveur large ; voir
 * `smart_signaux.PLAN_BRIEF`) ; les deux sont gardes cote a cote, apparies.
 * « Rien apres 3 a 4 h : sortir » n'est pas observable : les jalons s'arretent
 * a 120 min (dit).
 * ======================================================================== */
const SS = require('./smart_signaux');
const SMART_FILE_MAX = 50;            /* verdicts en attente d'un prix : CHOISI (quelques verdicts par jour attendus) */
const SMART_PAR_TOUR = 4;             /* verdicts pris par tour : CHOISI, un appel DexScreener chacun */
const SMART_LECTURES_PAR_TOUR = 4;    /* relectures de prix des ombres du signal, A PART du secours des ombres : CHOISI */
const SMART_ACHAT_MIN_OBS = 100;      /* la porte de « achat » : voir plus haut */
const SMART_RELEVES_MAX = 300;        /* ombres reglees gardees pour la page et le releve */
const SMART_LIGNES = { ACHETER: 'smart signal: buy', SURVEILLER: 'smart signal: watch' };
/* ---- LES SOURCES DU BRIEF V2 (15/10/2026, apres JUDGEBOT) ----
 * Lancements Pons lus sur la chaine, devs connus, IGNITION, copie de wallets,
 * rebond (smart_lancements.js). Chacune a SA ligne pour son vert (🟢), et tout
 * leur jaune (🟡) partage une ligne : ainsi chaque source se juge un jour
 * contre « achete ou retenu », comme « smart signal: buy ». Elles n'entrent
 * JAMAIS dans le tour, quel que soit COLONIE_SMART_SIGNAL : seule la ligne du
 * 1er brief a une porte (`smartPorte`), et rien ici ne l'ouvre pour elles.
 * Un jeton encore sur sa COURBE Pons n'a pas de prix DexScreener : son ombre
 * prend le prix du dernier echange de la courbe (`fournisseurPrixCourbe`, lu
 * par le detecteur), et se juge NETTE des frais d'aller-retour de la courbe
 * (`fraisPct`, 6 points, sonde du 15/10). */
const SMART_LIGNES_V2 = { lancement: 'smart launch: pons', dev: 'smart launch: known dev', ignition: 'smart launch: ignition', copie: 'smart copy: wallet', rebond: 'smart rebound' };
/* ---- AGENTLIFE (18/10/2026, agentlife.js) ----
 * Les alertes de l'autre bot du proprietaire entrent par le MEME chemin que les sources v2 : une
 * ligne par type d'alerte (« agentlife: rebound »…), jugee contre « achete ou retenu ». Elles
 * n'entrent JAMAIS dans le tour (comme toute source v2 : seule la ligne du 1er brief a une porte).
 * Ses bilans 7 jours sont les siens (plus haut de capitalisation, pas un prix vendable) : rien ici
 * ne les reprend. */
for (const [k, ligne] of Object.entries(require('./agentlife').LIGNES)) SMART_LIGNES_V2['agentlife_' + k] = ligne;
/* L'etat du lecteur (tours, alertes lues, transmises, erreurs), servi tel quel dans la vue : le serveur le pose. */
let etatAgentlife = null;
function fournisseurAgentlife(fn) { etatAgentlife = typeof fn === 'function' ? fn : null; }
const SMART_V2_WATCH = 'smart v2: watch';
function smartLigneDe(v) {
  if (v && v.source && SMART_LIGNES_V2[v.source]) return v.verdict === 'ACHETER' ? SMART_LIGNES_V2[v.source] : SMART_V2_WATCH;
  return SMART_LIGNES[v && v.verdict] || SMART_LIGNES.SURVEILLER;
}
let prixCourbeSmart = null;
/** Le detecteur donne le prix d'un jeton sur sa courbe suivie : (adr) ->
 *  { prix (USD), liq: null } | null. */
function fournisseurPrixCourbe(fn) { prixCourbeSmart = typeof fn === 'function' ? fn : null; }
function prixSurCourbe(adr) { try { const p = prixCourbeSmart ? prixCourbeSmart(adr) : null; return p && p.prix > 0 ? p : null; } catch (e) { return null; } }
function smartMode() {
  const v = String(process.env.COLONIE_SMART_SIGNAL || '').trim().toLowerCase();
  return v === 'achat' ? 'achat' : v === 'off' ? 'off' : 'observe';
}
function smartEtat() {
  if (!E.smartSignal || typeof E.smartSignal !== 'object') E.smartSignal = {};
  const S = E.smartSignal;
  for (const k of ['file', 'ombres', 'releves']) if (!Array.isArray(S[k])) S[k] = [];
  for (const k of ['audit', 'audit7', 'horizons', 'plan', 'compteurs']) if (!S[k] || typeof S[k] !== 'object') S[k] = {};
  return S;
}
function compteSmart(k, n) { const S = smartEtat(); S.compteurs[k] = (S.compteurs[k] || 0) + (n || 1); }

/** Un verdict du detecteur (smart_signaux.pourLaColonie). Il est mis en file :
 *  le tour suivant lui lit un prix et pose son ombre. Rend true s'il est pris. */
function signalSmart(v) {
  if (smartMode() === 'off') return false;
  if (!v || !/^0x[0-9a-f]{40}$/.test(String(v.jeton || '').toLowerCase())) return false;
  if (v.verdict !== 'ACHETER' && v.verdict !== 'SURVEILLER') return false;
  const source = v.source && SMART_LIGNES_V2[v.source] ? v.source : null;
  if (v.source && !source) return false;
  const S = smartEtat();
  const adr = String(v.jeton).toLowerCase();
  /* le meme jeton au meme verdict et de la meme source : une ombre, pas une par veille */
  if (S.file.some((x) => x.jeton === adr && x.verdict === v.verdict && (x.source || null) === source)
      || S.ombres.some((o) => o.adr === adr && o.verdict === v.verdict && (o.source || null) === source)) { compteSmart('doublon'); return false; }
  S.file.push({ jeton: adr, sym: v.sym ? String(v.sym).slice(0, 12) : null, verdict: v.verdict, t: Number(v.t) || Date.now(),
                source, courbe: !!(source && v.courbe), fraisPct: source && typeof v.fraisPct === 'number' && v.fraisPct >= 0 && v.fraisPct < 50 ? v.fraisPct : 0,
                conditions: Array.isArray(v.conditions) ? v.conditions.slice(0, 20) : [],
                wallets: Array.isArray(v.wallets) ? v.wallets.slice(0, 10) : [], inconnues: Array.isArray(v.inconnues) ? v.inconnues.slice(0, 20) : [] });
  if (S.file.length > SMART_FILE_MAX) { S.file.splice(0, S.file.length - SMART_FILE_MAX); compteSmart('fileDebordee'); }
  compteSmart('recus_' + v.verdict + (source ? '_' + source : ''));
  return true;
}

/** La porte de « achat » : la ligne ACHETER a-t-elle de quoi etre crue ? */
function smartPorte() {
  const l = smartLigne(SMART_LIGNES.ACHETER);
  const ref = (auditComplet().find((x) => x.cle === 'achete ou retenu')) || null;
  const raisons = [];
  if (!l || l.n < SMART_ACHAT_MIN_OBS) raisons.push('needs ' + SMART_ACHAT_MIN_OBS + ' observations at ' + HORIZON_REF + ' min, has ' + (l ? l.n : 0));
  if (!ref || ref.n < AUDIT_MIN_OBS) raisons.push('the reference (what we buy) has too few observations');
  else if (l && l.n && !(l.partMontes > ref.partMontes)) raisons.push('rises ' + l.partMontes + '% vs ' + ref.partMontes + '% for what we buy');
  if (l && l.n && !(l.nStrat > 0 && l.strat > 0)) raisons.push('the replayed exits are not positive');
  return { ouverte: raisons.length === 0, raisons, min: SMART_ACHAT_MIN_OBS };
}

/** Pris dans `rassemble` : chaque verdict en file recoit un prix et une ombre.
 *  En « observe », RIEN n'entre dans le tour. En « achat », un ACHETER entre
 *  dans le tour si la porte est ouverte. */
async function prendLesSignauxSmart(parAdresse) {
  const mode = smartMode();
  if (mode === 'off') return 0;
  const S = smartEtat();
  let pris = 0;
  const porte = mode === 'achat' ? smartPorte() : null;
  while (S.file.length && pris < SMART_PAR_TOUR) {
    const v = S.file.shift();
    pris++;
    const deja = parAdresse.get(v.jeton) || null;
    let t = deja;
    /* « observe » : une lecture qui n'ecrit pas le cache commun (la meme
       discipline que la sonde des jeunes) — une mesure ne change pas ce que
       le tour lira. */
    if (!t) {
      if (mode === 'achat' && !v.source && v.verdict === 'ACHETER' && porte && porte.ouverte) t = await jetonDepuisDex(v.jeton, 'smart');
      else {
        const d = await lisDex(v.jeton, { sansCache: true });
        t = (d && d.vu && d.prix > 0) ? { addr: v.jeton, sym: (d.sym || v.sym || '?').toUpperCase().slice(0, 12), pool: d.pool || null, prix: d.prix,
          liq: typeof d.liq === 'number' ? d.liq : null, mc: d.mc || 0, minutes: d.cree ? (Date.now() - d.cree) / 60000 : null, dex: d } : null;
        /* sur la courbe Pons : pas de DexScreener, le prix du dernier echange */
        if (!t && v.courbe) { const c = prixSurCourbe(v.jeton); if (c) t = { addr: v.jeton, sym: (v.sym || '?').toUpperCase().slice(0, 12), pool: null, prix: c.prix, liq: null, mc: 0, minutes: null, dex: null, surCourbe: true }; }
      }
    }
    if (!t || !(t.prix > 0)) { compteSmart('sansPrix'); continue; }
    noteOmbreSmart(t, v);
    if (mode === 'achat' && !v.source && v.verdict === 'ACHETER' && !deja) {
      if (porte && porte.ouverte) { t.smart = { verdict: v.verdict, t: v.t }; parAdresse.set(v.jeton, t); compteSmart('proposeAuTour'); }
      else compteSmart('porteFermee');
    }
    await dors(250);
  }
  return pris;
}

/** L'ombre du signal : la meme forme qu'une ombre de la colonie, dans SA liste. */
function noteOmbreSmart(t, v) {
  const S = smartEtat();
  const now = Date.now();
  S.ombres.push({
    adr: t.addr, sym: t.sym, pool: t.pool || null, prix0: t.prix, t: now, verdict: v.verdict, tVerdict: v.t,
    source: v.source || null, courbe: !!t.surCourbe, frais: t.surCourbe ? (v.fraisPct || 0) : 0,
    /* le cout d'aller-retour de la case (age×mc), comme les ombres de la
       colonie : la ligne se juge NETTE, comme la reference */
    caseFrott: litTrait(CASE_ESPERANCE_TRAIT, t),
    dexVu: !!(t.dex && t.dex.vu), mc0: Math.round(t.mc || 0), liq0: typeof t.liq === 'number' ? Math.round(t.liq) : null,
    minutes0: typeof t.minutes === 'number' ? Math.round(t.minutes) : null,
    wallets: (v.wallets || []).map((w) => ({ wallet: w.wallet, role: w.role, minutes: w.minutes })),
    inconnues: v.inconnues || [], jalons: {},
  });
  compteSmart('ombres_' + v.verdict + (v.source ? '_' + v.source : ''));
}

/** Les prix des ombres du signal que le tour n'a pas cotees : leurs PROPRES
 *  relectures, jamais les places de `secoursOmbres`. */
async function secoursSmart(marche) {
  const S = smartEtat();
  if (!S.ombres.length) return 0;
  const now = Date.now();
  let n = 0;
  for (const o of S.ombres) {
    if (n >= SMART_LECTURES_PAR_TOUR) break;
    if (marche[o.adr] && marche[o.adr].prix > 0) continue;
    const age = (now - o.t) / 60000;
    if (!HORIZONS.some((h) => o.jalons[h] === undefined && jalonValable(h, age))) continue;
    n++;
    const x = await lisDex(o.adr, { sansCache: true });
    if (x && x.vu && x.prix > 0) { marche[o.adr] = { prix: x.prix, liq: typeof x.liq === 'number' ? x.liq : null }; o.muets = 0; }
    else if (o.courbe && prixSurCourbe(o.adr)) { const c = prixSurCourbe(o.adr); marche[o.adr] = { prix: c.prix, liq: null }; o.muets = 0; }
    else o.muets = (o.muets || 0) + 1;
    await dors(250);
  }
  return n;
}

/** La ligne d'audit du signal, au format de `E.audit` (n, s, montes,
 *  effondres, nStrat, strat), et sa fenetre de 7 jours. */
function noteSmartAudit(cle, r) {
  const S = smartEtat();
  const a = S.audit[cle] || (S.audit[cle] = { n: 0, s: 0, montes: 0, effondres: 0 });
  a.n++; a.s += r;
  if (r >= 20) a.montes++;
  if (r <= -30) a.effondres++;
  const j = jourAudit(Date.now());
  /* les jours UTC gardes : ceux de `purge7` */
  const garde = new Set();
  for (let i = 0; i < AUDIT7_JOURS; i++) garde.add(jourAudit(Date.now() - i * JOUR_MS));
  for (const k in S.audit7) if (!garde.has(k)) delete S.audit7[k];
  const J = S.audit7[j] || (S.audit7[j] = {});
  const b = J[cle] || (J[cle] = { n: 0, s: 0, montes: 0, effondres: 0 });
  b.n++; b.s += r;
  if (r >= 20) b.montes++;
  if (r <= -30) b.effondres++;
}
function noteSmartHorizon(cle, h, r) {
  const S = smartEtat();
  const H = S.horizons[cle] || (S.horizons[cle] = {});
  const c = H[h] || (H[h] = { n: 0, s: 0, montes: 0 });
  c.n++; c.s += r;
  if (r >= 20) c.montes++;
}
/** Une ombre du signal part : sortie en vigueur et plan du brief, sur les
 *  memes jalons, cote a cote. */
function rejoueOmbreSmart(o) {
  if (!o || o.rejouee) return;
  o.rejouee = true;
  const S = smartEtat();
  const cle = smartLigneDe(o);
  if (!o.jalons || o.jalons[HORIZON_REF] === undefined) {
    const a = S.audit[cle] || (S.audit[cle] = { n: 0, s: 0, montes: 0, effondres: 0 });
    a.sansLecture = (a.sansLecture || 0) + 1;
  } else {
    const rs = rejoue(o.jalons);
    const rb = rejoue(o.jalons, SS.PLAN_BRIEF);
    if (rs !== null) { const a = S.audit[cle]; a.nStrat = (a.nStrat || 0) + 1; a.strat = (a.strat || 0) + rs; }
    if (rb !== null) {
      const p = S.plan[cle] || (S.plan[cle] = { n: 0, s: 0, gagnants: 0, nApparie: 0, ecart: 0 });
      p.n++; p.s += rb; if (rb > 0) p.gagnants++;
      if (rs !== null) { p.nApparie++; p.ecart += rb - rs; }
    }
    o.rejeu = { vigueur: rs, brief: rb };
  }
  S.releves.unshift({ t: o.t, adr: o.adr, sym: o.sym, verdict: o.verdict, source: o.source || null, courbe: !!o.courbe, mc0: o.mc0, minutes0: o.minutes0, jalons: o.jalons,
                      vigueur: o.rejeu ? o.rejeu.vigueur : null, brief: o.rejeu ? o.rejeu.brief : null, disparue: !!o.disparue,
                      wallets: (o.wallets || []).map((w) => w.role) });
  if (S.releves.length > SMART_RELEVES_MAX) S.releves.length = SMART_RELEVES_MAX;
}
/** Les ombres du signal a leurs echeances : la MEME arithmetique que
 *  `regleLesOmbres` (jalon valable, prix vendable, piscine evaporee a -95 %,
 *  net du cout de case a l'echeance de reference), sur SA liste, vers SA
 *  ligne. Rien de la colonie n'est touche : ni ses compteurs, ni sa memoire. */
function regleLesSmart(marche) {
  const S = smartEtat();
  if (!S.ombres.length) return 0;
  const now = Date.now();
  const dernier = HORIZONS[HORIZONS.length - 1];
  let n = 0;
  S.ombres = S.ombres.filter((o) => {
    const age = (now - o.t) / 60000;
    if (now - o.t > OMBRE_OUBLI_MS) { rejoueOmbreSmart(o); return false; }
    const cle = smartLigneDe(o);
    const x = marche[o.adr];
    if (!(x && x.prix > 0) && o.dexVu && (o.muets || 0) >= OMBRE_SILENCES && age >= HORIZON_REF && o.jalons[HORIZON_REF] === undefined) {
      o.jalons[HORIZON_REF] = OMBRE_DISPARUE; o.disparue = true;
      noteSmartAudit(cle, OMBRE_DISPARUE - coutCelluleDe(o));
      noteSmartHorizon(cle, HORIZON_REF, OMBRE_DISPARUE);
      n++;
      rejoueOmbreSmart(o);
      return false;
    }
    if (x && x.prix > 0) {
      const brutR = (x.prix - o.prix0) / o.prix0 * 100;
      if (!isFinite(brutR) || brutR > REND_MAX || brutR < REND_MIN) { compteSmart('aberrante'); rejoueOmbreSmart(o); return false; }
      const r = rendementVendablePur(brutR, typeof x.liq === 'number' ? x.liq : null);
      for (const h of HORIZONS) {
        if (o.jalons[h] !== undefined || !jalonValable(h, age)) continue;
        o.jalons[h] = Math.round(r * 10) / 10;
        noteSmartHorizon(cle, h, r);
        if (h === HORIZON_REF) { noteSmartAudit(cle, r - coutCelluleDe(o) - (o.frais || 0)); n++; }
      }
    }
    if (age <= dernier + Math.max(5, dernier * 0.5)) return true;
    rejoueOmbreSmart(o);
    return false;
  });
  return n;
}
/** La ligne du signal au format d'`auditComplet` (cumul et 7 jours). */
function smartLigne(cle) {
  const S = smartEtat();
  const a = S.audit[cle];
  if (!a) return null;
  const b = { n: 0, s: 0, montes: 0, effondres: 0 };
  for (const j in S.audit7) { const x = S.audit7[j][cle]; if (x) { b.n += x.n; b.s += x.s; b.montes += x.montes; b.effondres += x.effondres; } }
  return { cle, n: a.n, moyenne: a.n ? Math.round(a.s / a.n * 10) / 10 : null, montes: a.montes, effondres: a.effondres,
           partMontes: a.n ? Math.round(a.montes / a.n * 100) : null,
           nStrat: a.nStrat || 0, strat: a.nStrat ? Math.round(a.strat / a.nStrat * 10) / 10 : null, sansLecture: a.sansLecture || 0,
           n7: b.n, partMontes7: b.n ? Math.round(b.montes / b.n * 100) : null, moyenne7: b.n ? Math.round(b.s / b.n * 10) / 10 : null };
}
/** La mesure d'une source v2 pour le journal PUBLIC (smart_public.js, 21/10/2026) : sa ligne
 *  verte (ACHETER) contre « achete ou retenu », au meme horizon (HORIZON_REF). null si la source
 *  n'a pas de ligne. Le public s'en sert pour RETROGRADER un vert qui monte moins souvent que ce
 *  que la colonie achete — jamais pour promouvoir. */
function mesureSourceSmart(source) {
  const cle = SMART_LIGNES_V2[source];
  if (!cle) return null;
  const l = smartLigne(cle) || { n: 0, partMontes: null };
  const ref = auditComplet().find((x) => x.cle === 'achete ou retenu') || null;
  return { cle, n: l.n || 0, partMontes: l.partMontes, moyenne: l.moyenne == null ? null : l.moyenne, min: SMART_ACHAT_MIN_OBS, horizon: HORIZON_REF,
           ref: ref ? { n: ref.n, partMontes: ref.partMontes } : null, refMin: AUDIT_MIN_OBS };
}
/** Ce que /ai/colonie montre du signal (champ `smartSignal`). Des codes et des
 *  chiffres, en anglais : la page est publique. */
function smartVue() {
  const S = smartEtat();
  const ref = auditComplet().find((x) => x.cle === 'achete ou retenu') || null;
  const cles = Object.keys(SMART_LIGNES).map((v) => [v, SMART_LIGNES[v], null])
    .concat(Object.keys(SMART_LIGNES_V2).map((src) => ['ACHETER', SMART_LIGNES_V2[src], src])).concat([['SURVEILLER', SMART_V2_WATCH, 'v2']]);
  const lignes = cles.map(([v, cle, src]) => {
    const l = smartLigne(cle) || { cle, n: 0 };
    const H = S.horizons[cle] || {};
    const par = HORIZONS.map((h) => { const c = H[h]; return { h, n: c ? c.n : 0, partMontes: c && c.n ? Math.round(c.montes / c.n * 100) : null, moyenne: c && c.n ? Math.round(c.s / c.n * 10) / 10 : null }; });
    const p = S.plan[cle];
    return Object.assign(l, { verdict: v, source: src, horizons: par, assez: (l.n || 0) >= SMART_ACHAT_MIN_OBS,
      planBrief: p ? { n: p.n, moyenne: Math.round(p.s / p.n * 10) / 10, partGagnantes: Math.round(p.gagnants / p.n * 100),
                       apparies: p.nApparie, ecartMoyen: p.nApparie ? Math.round(p.ecart / p.nApparie * 10) / 10 : null } : null });
  });
  return { mode: smartMode(), porte: smartPorte(), min: SMART_ACHAT_MIN_OBS, horizonRef: HORIZON_REF,
           reference: ref ? { n: ref.n, partMontes: ref.partMontes, moyenne: ref.moyenne, strat: ref.strat, n7: ref.n7, partMontes7: ref.partMontes7 } : null,
           lignes, enAttente: S.file.length, ombres: S.ombres.length, compteurs: S.compteurs,
           planBrief: 'stop -30%, at x2 sell 75%, keep 25% with a 100-pt trailing stop, out at the last read (120 min; the brief says 3-4 h)',
           releves: S.releves.slice(0, 30) };
}

/** Ce que le detecteur demande a la colonie pour juger un jeton : ses lecteurs
 *  et ses caches (DexScreener sans ecrire le cache commun, GoPlus et la LP v2
 *  par leurs caches partages — un appel en vol est partage, jamais double). */
async function faitsPourSmart(adr) {
  const a = String(adr || '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(a)) return null;
  const d = await lisDex(a, { sansCache: true });
  if (!d || !d.vu) return { mc: null, liq: null, taxe: null };
  const t = { addr: a, pool: d.pool || null };
  await lisGoplus(t);
  const g = t.g || {};
  let lpPartLibre = null;
  if (/^0x[0-9a-f]{40}$/i.test(String(d.pool || ''))) {
    const lp = await litLp(t);
    if (lp && lp.vu && typeof lp.brulee === 'number') lpPartLibre = Math.min(100, lp.brulee + (typeof g.lp === 'number' ? g.lp : 0));
  }
  return { mc: d.mc || null, liq: typeof d.liq === 'number' ? d.liq : null, sym: d.sym || null, ch_h6: typeof d.ch_h6 === 'number' ? d.ch_h6 : null,
           taxe: g.taxeSue ? { achat: g.buyTax, vente: g.sellTax } : null, honeypot: g.have ? !!g.honeypot : null, lpPartLibre };
}

async function rassemble() {
  const parAdresse = new Map();
  for (const t of await lisPools()) if (!parAdresse.has(t.addr)) parAdresse.set(t.addr, t);

  for (const flux of ['profils', 'boosts', 'boostsTop']) {
    const adrs = await lisFluxDex(flux);
    let pris = 0;
    for (const a of adrs) {
      if (parAdresse.has(a)) continue;
      if (pris >= 6) break;                        /* un flux ne monopolise pas le budget */
      const c = E.connus[a];
      if (c && c.permanent) continue;              /* deja banni : pas meme un appel */
      const t = await jetonDepuisDex(a, flux);
      pris++;
      if (t && t.prix > 0) parAdresse.set(a, t);
      await dors(250);
    }
    await dors(400);
  }
  /* ---- LES CONTRATS POSTES DANS UN CANAL TELEGRAM ----
   * Une source d'adresses de plus, lue passivement sur l'apercu public. Elle
   * ne fait que PROPOSER : `jetonDepuisDex` verifie la chaine et jette toute
   * adresse sans paire `robinhood`, donc une adresse hors chaine ou un mint
   * Solana ne survit pas. Le trait `origine = 'telegram'` laisse la colonie
   * apprendre ce que vaut le canal, au lieu qu'on en decide ici. */
  try {
    const { adresses, erreurs } = await tgCanal.adressesRecentes();
    noteService('telegram', erreurs.length === 0,
      erreurs.map((e) => e.canal + ': ' + e.message).join(' · ').slice(0, 60));
    let pris = 0;
    for (const x of adresses) {
      const { addr } = x;
      if (parAdresse.has(addr)) continue;
      if (pris >= TG_PAR_TOUR) break;
      const c = E.connus[addr];
      if (c && c.permanent) continue;                                   /* banni : pas meme un appel */
      if (c && Date.now() - (c.dernier || 0) < SURV_MIN_MS) continue;   /* deja juge, rien de neuf */
      const t = await jetonDepuisDex(addr, 'telegram');
      pris++; compte('telegram');
      /* Le module retient ce qui n'est PAS sur Robinhood (plus redemande avant
         six heures : c'etait 2 039 appels en cinq jours, releve du 26 septembre). */
      tgCanal.note(addr, x, t && t.prix > 0 ? 'proposé' : 'hors robinhood');
      if (t && t.prix > 0) parAdresse.set(addr, t);
      await dors(250);
    }
  } catch (e) { noteService('telegram', false, String(e.message || e).slice(0, 50)); }
  /* ---- LES CONTRATS SOUMIS PAR LES JOUEURS (voir `soumets`) ---- */
  SOUMIS.duTour = [];
  for (let pris = 0; SOUMIS.file.length && pris < SOUMIS_PAR_TOUR; pris++) {
    const v = SOUMIS.file.shift();
    const c = E.connus[v.adr];
    if (c && c.permanent) { v.etat = 'banni'; continue; }
    const deja = parAdresse.get(v.adr);
    /* Deja dans le tour par un flux : l'origine reste celle du premier qui l'a vu. */
    const t = deja || await jetonDepuisDex(v.adr, 'soumis');
    compte('soumisLu');
    if (t && t.prix > 0) {
      v.essais = (v.essais || 0) + 1;
      Object.assign(v, { etat: 'lu', sym: t.sym, minutes: t.minutes, liq: t.liq });
      if (v.essais > 1) t.soumisEnTete = true;
      SOUMIS.duTour.push(v);
      if (!deja) parAdresse.set(v.adr, t);
    } else v.etat = 'hors robinhood';
    await dors(250);
  }
  /* ---- LES GRADUES PONS DES SIX DERNIERES HEURES ----
   * Ils ont un pool depuis leur graduation, donc DexScreener les sert ; on
   * les pousse dans le tour, les plus frais d'abord, au plus six a la fois. */
  try {
    const P = await lisPons();
    const now = Date.now();
    const frais = Object.keys(P.jetons || {})
      .filter((a) => now - P.jetons[a].gradue <= AGE_MAX_MIN * 60000)
      .sort((a, b) => P.jetons[b].gradue - P.jetons[a].gradue);
    let pris = 0;
    const maxPons = poussesPour('pons', PONS_PAR_TOUR);
    for (const a of frais) {
      if (parAdresse.has(a)) continue;
      if (pris >= maxPons) break;
      const c = E.connus[a];
      if (c && c.permanent) continue;
      if (c && Date.now() - (c.dernier || 0) < SURV_MIN_MS) continue;   /* deja juge, rien de neuf */
      const t = await jetonDepuisDex(a, 'pons');
      pris++; compte('poussePons');
      if (t && t.prix > 0) parAdresse.set(a, t);
      await dors(250);
    }
  } catch (e) { noteService('pons', false, e.message); }
  /* ---- ET LES AUTRES LAUNCHPADS ----
   * Secretpad dans les blocs, hood.fun sur son tableau ; chacun en panne
   * reste en panne pour lui seul. */
  try { await lisSecretpad(); await lisHood(); await poussePads(parAdresse); }
  catch (e) { noteService('secretpad', false, e.message); }
  /* Et ceux qu'on avait mis de cote, maintenant qu'ils ont eu le temps
     d'exister. C'est la seule source qui serve autre chose que du tout neuf. */
  for (const t of await reprises(parAdresse)) if (!parAdresse.has(t.addr)) parAdresse.set(t.addr, t);
  /* Les verdicts du brief (15/10) : une ombre a part chacun ; en « achat » et
     porte ouverte seulement, un ACHETER entre dans le tour. Voir
     `prendLesSignauxSmart`. */
  try { await prendLesSignauxSmart(parAdresse); } catch (e) { compteSmart('erreur'); }
  /* Quelle que soit la source, un jeton que pons connait porte ce que pons
     en sait. */
  return [...parAdresse.values()].map(annotePons).map(annotePads);
}

async function tour() {
  if (enCours) return;
  enCours = true;
  try {
    E.tours = (E.tours || 0) + 1;
    E.toursDepuisOrdre = (E.toursDepuisOrdre || 0) + 1;
    /* Avant tout le reste, et sans lire quoi que ce soit : les positions dont
       le prix n'a jamais pu etre relu liberent leur place. */
    abandonneLesPerdues();
    /* ---- RIEN DE VIEUX N'ENTRE ----
     * Le but est d'analyser du NEUF. Un seul jeton etabli dans le pipeline
     * suffit a fausser ce que les agents apprennent. */
    const tout = (await rassemble()).filter((t) => t.liq >= 500 && t.prix > 0);
    const liste = parBandes(tout.filter((t) => t.minutes !== null && t.minutes <= AGE_MAX_MIN));
    /* Un soumis deja passe une fois sans etre atteint : en tete (voir SOUMIS_ESSAIS). */
    for (let i = liste.length - 1, k = 0; i >= k; i--) if (liste[i].soumisEnTete) { liste.unshift(liste.splice(i, 1)[0]); k++; i++; }
    /* ---- ET LES OBSERVES, EN QUEUE ----
     * Les plus jeunes des trop vieux d'abord : ce sont eux qui repondent a la
     * question posee — « six heures, est-ce trop tot ? ». Ils sont ajoutes
     * APRES la liste, donc le neuf garde la main sur le budget du tour. */
    const observes = OBS_PAR_TOUR > 0 ? tout
      .filter((t) => t.minutes !== null && t.minutes > AGE_MAX_MIN && t.minutes <= OBS_AGE_MAX_MIN)
      .sort((a, b) => a.minutes - b.minutes)
      .slice(0, OBS_PAR_TOUR) : [];
    for (const t of observes) { t.observation = true; liste.push(t); compte('observeVieux'); }
    if (!liste.length) throw new Error('no new token liquid enough');

    /* Les prix d'abord : une position due se ferme au prix qu'on vient de
       lire, pas au suivant. */
    const prix = {};
    for (const t of liste) { prix[t.addr] = { prix: t.prix, liq: t.liq, mc: t.mc || 0, src: 'feed listing' }; posePrix(t.addr, t.prix); }

    /* ---- UNE POSITION DONT LE JETON A QUITTE LE FLUX ----
     * Les flux ne servent que du NEUF. Une position tenue quarante minutes voit
     * donc son jeton en sortir avant d'etre reglee, et il n'y avait alors plus
     * aucun prix pour elle : elle restait ouverte pour toujours, affichant
     * « prix non relu », et occupait une des six places. Six positions coincees,
     * et la colonie cesse d'acheter — sans erreur nulle part, avec un ecran qui
     * a l'air normal.
     * On va donc chercher leur prix a l'adresse, directement. C'est un appel
     * chacune, plafonne, et seulement pour celles que les flux n'ont pas
     * couvertes. Un prix relu reste un prix relu : rien n'est extrapole depuis
     * l'ancien, ce qui serait fabriquer le resultat qu'on mesure. */
    /* ==========================================================================
     * LE PRIX DE VENTE EST LU AU MOMENT DE LA VENTE
     *
     * « À 18h15 il vend ça, qui est à 15K de market cap, acheté à 10K, et il
     *   dit +1 % : il n'actualise pas assez vite les données. »
     *
     * Mesure sur BTC-69, le 4 septembre. La colonie a ferme a 0,000009793 —
     * le cours de 16:07 — a 16:15, quand la chandelle de la minute disait
     * 0,0000143 a 0,0000148. Huit minutes de retard : +1,3 % annonce, +48 %
     * reel. Le prix venait de la liste des flux, relue en tete de tour, et le
     * secours passait par un cache de dix minutes — une « relecture » qui
     * rendait l'ancien chiffre.
     *
     * Chaque position ouverte est donc recotee a l'adresse, cache contourne,
     * juste avant que `regle` decide. Six appels au plus par tour, pour des
     * positions qui valent chacune une mise. Le prix garde sa source et son
     * age, et la vente les ecrit : un chiffre qui ne dit pas d'ou il vient ne
     * peut pas etre contredit.
     * ======================================================================== */
    let secours = 0, recotes = 0;
    for (const p of E.positions) {
      const deja = prix[p.adr];
      const orphelin = !(deja && deja.prix > 0);
      /* Le secours des orphelines reste plafonne : il ne mange pas le budget
         du tour. La recote d'une position que les flux cotent deja n'est pas
         un secours, c'est la lecture du moment. */
      if (orphelin && secours >= 4) continue;
      if (orphelin) secours++;
      /* Dans SA piscine : c'est celle ou le miroir vendra. */
      const d = await lisDex(p.adr, { frais: true, pool: p.pool || null });
      if (d && d.vu && d.prix > 0) {
        prix[p.adr] = { prix: d.prix, liq: (typeof d.liq === 'number') ? d.liq : null, mc: d.mc || 0, src: 'DexScreener', lu: Date.now(),
                        autrePiscine: !!d.autrePiscine };
        posePrix(p.adr, d.prix);
        /* Une lecture est une lecture : sans ca, une position que SEUL le
           secours sait coter serait abandonnee alors qu'on la suit tres bien. */
        p.prixLu = Date.now();
        if (!orphelin) recotes++;
      }
      await dors(250);
    }
    if (secours) compte('prixDeSecours', secours);
    if (recotes) compte('prixRecote', recotes);
    /* Et les ombres arrivees a echeance que les flux ne cotent plus : sans
       ca, on n'apprend que des survivants. Voir `secoursOmbres`. */
    await secoursOmbres(prix);

    /* On revient voir ce qu'on a vendu tot : c'est la que la lecon se forme. */
    regleLesSuites(prix);
    regleLesPaliers(prix);
    regleLesOmbres(prix);
    const fermees = regle(prix);
    /* Les ombres du signal du brief, sur une COPIE des prix : leurs relectures
       ne doivent rien apporter aux positions ni aux ombres de la colonie. */
    try { const marcheSmart = Object.assign({}, prix); await secoursSmart(marcheSmart); regleLesSmart(marcheSmart); }
    catch (e) { compteSmart('erreur'); }

    /* ---- CE QU'ON NE REPAIE PAS ----
     * Les bannis sortent sans un appel. Les deja-juges dont rien n'a bouge
     * aussi. Le budget d'appels va aux jetons qu'on n'a jamais vus — ce qui,
     * a budget constant, en fait examiner davantage. */
    /* ==========================================================================
     * LES PLACES DU TOUR VONT A CEUX QUI COUTENT QUELQUE CHOSE
     *
     * « Comment faire pour qu il trouve plus de paires ETH ? »
     *
     * Mesure le 4 septembre : la chaine fait naitre une vingtaine de pools par
     * minute, le flux les voit TOUTES (soixante pools couvrent six minutes,
     * le tour en dure deux et demie). Ce n est pas le flux qui manque : c est
     * la place. Vingt examens par tour, et sur les vingt de ce tour-la, huit
     * etaient cotes en USDG et cinq trop jeunes — treize places prises par des
     * jetons que le Scout refuse SANS UN APPEL, sur les seuls chiffres du flux.
     * Sept vraies paires ETH examinees sur une soixantaine nees.
     *
     * Un refus qui ne coute rien ne prend donc plus de place : le Scout est
     * consulte d avance, sur le flux, et seuls les jetons qu il laisse passer
     * — ceux qui vont couter des appels — comptent dans les places. Les
     * refuses passent quand meme par le pipeline, pour l audit et pour
     * l ombre : ils ne coutent rien. EXAMENS_TOUR regle les places.
     * ======================================================================== */
    const aVoir = [], ecartes = [];
    let payants = 0;
    for (const t of liste) {
      const d = doitExaminer(t);
      if (!d.oui) { ecartes.push({ sym: t.sym, pourquoi: d.pourquoi }); continue; }
      const gratuit = !!vetoScout(t);
      if (!gratuit && payants >= EXAMENS_TOUR) continue;
      aVoir.push(t);
      if (!gratuit) payants++;
    }
    compte('reexamensEvites', ecartes.length);

    /* ---- LE PIPELINE, GARDE PAR GARDE ----
     * Chaque garde ne fait lire que ce dont il a besoin, et un refus arrete
     * tout de suite : les services des gardes suivants ne sont pas appeles. */
    const gardes = gardesEnOrdre();
    const examines = [];
    let ouvertes = 0, appelsTotal = 0, conseils = 0, sondesDex = 0, sondesAge = 0, snipesSonde = 0;
    let budgetDit = false;
    for (const t of aVoir) {
      /* ---- LE BUDGET COMPTE DES APPELS, PAS DES JETONS ----
       * C'etait un `break` : une fois le budget atteint, la boucle s'arretait
       * net. Or elle contient AUSSI les jetons que le Scout refuse sur les
       * seuls chiffres du flux, qui ne coutent aucun appel — et ceux-la se
       * faisaient effacer par un plafond qui ne les concernait pas. Selon le
       * nombre d'appels que les premiers avaient consomme, quinze refus
       * gratuits en devenaient cinq, d'une execution a l'autre : c'est ce qui
       * faisait clignoter le banc, et c'est surtout ce qui aurait efface les
       * jetons mis en observation, tous en queue de liste.
       * On saute donc ce qui COUTE, et on laisse passer ce qui est gratuit. */
      if (appelsTotal >= BUDGET_TOUR && !vetoScout(t)) {
        compte('budgetAtteint');
        if (!budgetDit) { releve('budget'); budgetDit = true; }
        continue;
      }
      t.lu = { pools: true }; t.appels = 0;
      if (t.dex) t.lu.dex = true;           /* les flux DexScreener l'ont deja paye */
      let refus = null, quiRefuse = null;

      for (const a of gardes) {
        /* ---- L'EPREUVE N'EST PAS UN VETO SYNCHRONE ----
         * Le Cobaye figure dans l'ordre — c'est la que la page doit le
         * dessiner, et c'est la qu'il travaille — mais son epreuve demande un
         * appel reseau et se joue plus bas, une fois la note rendue. Le
         * laisser traverser cette boucle lui aurait compte un « vu » et un
         * « ok » pour CHAQUE jeton arrive jusqu'ici, y compris ceux dont la
         * sortie n'a jamais ete testee — et la colonie se reorganise sur ces
         * chiffres-la. */
        if (a.role === 'epreuve') continue;
        await assure(t, besoinsDe(a));
        compte(a.key + 'Vu');
        const veto = VETOS[a.key];
        const r = veto ? veto(t) : null;
        if (r) {
          refus = r; quiRefuse = a.key; compte(a.key + 'Bloque');
          /* Les refus de la baleine par tranche, en examens (27/09). */
          if (a.key === 'whale') { const tb = trancheBaleineDe(r); if (tb) compte('whaleBloque_' + tb); }
          break;
        }
        compte(a.key + 'Ok');
      }
      /* L'essai des jeunes : un refus « pas encore indexe » rejuge avec DexScreener lu. */
      if (refus && quiRefuse === 'oracle' && familleRefus(refus) === NON_INDEXE && await essaieJeune(t)) {
        refus = null; quiRefuse = null; t.exploration = 'jeune';
      }
      appelsTotal += t.appels;
      /* ---- LE SCOUT ETAIT COMPTE DEUX FOIS ----
       * `compte(a.key + 'Vu')` dans la boucle des gardes compte deja chaque
       * examen du Scout ; un second `compte('scoutVu')` ici le doublait
       * (rapport du 27/09 : 853 822 = 2 × 426 911 = scoutOk + scoutBloque). Ce
       * compteur-ci devient ce qu'il voulait dire : les jetons EXAMINES. */
      compte('examines');
      if (t.lu.goplus && !(t.g && t.g.have)) compte('goplusMuet');
      /* Et si le Warden a lu le BYTECODE a la place de GoPlus, et ce qu'il y a
         vu : c'est ce qui dit, dans l'alerte, si le trou est couvert. */
      if (t.lu.goplus && t.g && t.g.erreur) compte('goplusMuetErreur');
      if (t.lu.goplus) releve('warden', { lu: !!(t.g && t.g.have),
                                          /* GoPlus a refuse, il n'a pas « rien trouve » (27/09). */
                                          erreur: !!(t.g && t.g.erreur),
                                          age: (typeof t.minutes === 'number' && isFinite(t.minutes)) ? Math.round(t.minutes) : null,
                                          code: !!(t.octets && t.octets.vu && !t.octets.deGoplus),
                                          drapeau: !!(t.octets && t.octets.vu && !t.octets.deGoplus
                                                      && (t.octets.mint || t.octets.liste || t.octets.pause || t.octets.frais)) });

      let an = null;
      if (!refus) {
        an = analyse(t);
        t.an = an;
        /* ---- ON NE LE CONSULTE QUE LA OU IL SERT ----
         * Sur un honeypot ou sur une note de douze, il n'y a rien a arbitrer :
         * l'appel serait paye pour confirmer une evidence. La bande autour du
         * seuil est exactement l'endroit ou la note ne tranche pas. */
        const sl = seuilCourant();
        if (conseillerActif() && conseils < CONSEIL_MAX_PAR_TOUR
            && an.score >= sl - CONSEIL_MARGE && an.score <= sl + CONSEIL_MARGE) {
          conseils++;
          t.conseil = await conseille(t);
          if (t.conseil) { an = analyse(t); t.an = an; compte('conseilRendu'); }
        }
        if (!an.achete) { refus = 'score too low'; quiRefuse = 'oracle'; compte('oracleBloque'); }
        else {
          /* ---- L'EPREUVE DE VENTE, JUSTE AVANT L'ACHAT ----
           * Le jeton a tout passe : c'est maintenant, et seulement maintenant,
           * que la simulation vaut ses appels. */
          compte('cobayeVu');
          /* Qui tient la liquidite : deux lectures, et seulement sur un jeton
             qu'on s'apprete a acheter — comme l'epreuve de sortie. */
          t.lp = await litLp(t);
          if (t.lp && t.lp.vu) t.appels += 3;
          t.epreuve = await simuleVente(t);
          t.appels += (t.epreuve.essais || 0);
          const bloque = vetoCobaye(t);
          if (bloque) { refus = bloque; quiRefuse = 'cobaye'; compte('cobayeBloque'); }
          else if (t.epreuve.teste) compte('cobayeOk');
          else compte('cobayeIncertain');
          releve('cobaye', { verdict: bloque ? 'bloque' : (t.epreuve.teste ? 'ok' : 'incertain'),
                             raison: (!bloque && !t.epreuve.teste && t.epreuve.raison) || null });
          /* On recalcule : le resultat de l'epreuve est un trait, et il doit
             entrer dans ce que les agents retiendront de ce jeton. */
          an = analyse(t); t.an = an;
        }
      } else {
        /* Refuse avant la note : on la calcule quand meme pour la
           surveillance, sur ce qu'on a lu — elle dira si ca valait la peine
           d'y revenir. Rien n'est invente : les champs non lus restent
           inconnus, et l'inconnu ne rapporte pas de points. */
        an = analyse(t);
        t.an = an;
      }
      /* ---- LE PRIX D'ENTREE EST CELUI DE L'ACHAT, PAS CELUI DU FLUX ----
       *
       * « Le miroir perd des sous. » HASHSTR, 11 septembre : le papier compte
       * +59,9 %, et les DEUX portefeuilles miroir touchent +18,5 % et +21,0 %
       * sur le meme jeton, aux memes instants. Quarante et un points d'ecart
       * sur un GAGNANT. Et ZALA le meme jour, dans l'autre sens : le papier
       * compte -35,0 %, le miroir ne perd que -20,5 %.
       *
       * Les deux s'expliquent par UNE cause. `prix0` etait `t.prix`, c'est-a-
       * dire le prix lu par le flux AU DEBUT DU TOUR — avant le rassemblement
       * des sources, avant les gardes, avant les lectures de chaine, avant
       * l'epreuve du Cobaye. Le miroir, lui, achete a la fin de tout cela. Sur
       * un jeton qui fait +100 % en cinq minutes — et c'est exactement ce que
       * la colonie cherche — ces minutes valent des dizaines de points.
       *
       * En resolvant sur HASHSTR : pour que +59,9 % du papier devienne +18,5 %
       * du miroir a la meme sortie, l'entree reelle etait 35 % plus haut. Sur
       * ZALA, 18 % plus bas. Le papier n'etait pas optimiste : il etait EN
       * AVANCE. Il achetait a un prix qui n'existait plus.
       *
       * On relit donc le prix sur la piscine du jeton juste avant d'ouvrir.
       * Un appel, et seulement pour les jetons qu'on va reellement acheter —
       * une poignee par jour. Sans reponse, on garde l'ancien comportement :
       * un prix suppose vaut mieux qu'aucune position, et c'est ce qui se
       * faisait jusqu'ici. */
      if (!refus) {
        try {
          const frais = await lisPiscine(t.pool);
          if (frais && frais.prix > 0 && t.prix > 0) {
            const derive = (frais.prix - t.prix) / t.prix * 100;
            if (isFinite(derive) && Math.abs(derive) <= DERIVE_MAX) {
              t.prixAchat = frais.prix;
              noteDerive(derive);
            } else if (isFinite(derive)) {
              /* Une derive absurde ne decrit pas le marche : elle decrit une
                 lecture abimee, ou une piscine qui vient d'etre videe. On ne
                 s'en sert pas, et on la compte a part. */
              compte('deriveAberrante');
            }
          }
          entreeDevisee(t, frais);
        } catch (e) { compte('deriveNonLue'); }
      }
      /* ---- LE RACHAT TROP AU-DESSUS DE CE QU'ON A DEJA PAYE ----
       * Apres la relecture, pas avant : le garde compare le prix que `ouvre`
       * bookerait (`prixDEntree`) au plus bas prix deja booke sur ce jeton et
       * cette piscine. Refus du Closer, donc ombre et ligne d'audit comme les
       * autres gardes ; et sans `ouvre`, aucun signal d'achat, donc aucun
       * ordre du miroir. Voir `vetoRentree` (18/10/2026, n=14). */
      if (!refus) {
        compte('rentreeVue');
        const rr = vetoRentree(t);
        if (rr) { refus = rr; quiRefuse = 'closer'; compte('rentreeRefusee'); }
      }
      /* ---- STAGE 2 : LA FENETRE PRE-INDEX, EN OBSERVATION (12/12/2026) ----
       * Le candidat marque `preIndex` (vetoOracle) a franchi TOUTES les portes
       * reelles — baleine, warden, plancher, cobaye, relecture, rachat. En REEL
       * il serait achete ici meme par `ouvre` (CAPTURE_PREINDEX=reel, ce bloc ne
       * tire pas). En OBSERVE on ne l'achete PAS : on pose un refus d'une famille
       * propre, pour qu'il laisse une ombre et une ligne d'audit comme un veto,
       * et MESURER — en prix d'entree reels — ce que la fenetre aurait rendu,
       * avant d'y risquer un centime. Sans `ouvre`, aucun signal, aucun ordre du
       * miroir. */
      if (!refus && t.preIndex && capturePreIndex() === 'observe') {
        refus = 'pre-index would-buy: graduated, priced on GeckoTerminal, cleared every gate';
        quiRefuse = 'preindex';
        compte('preIndexOmbre');
      }
      /* La sonde DexScreener des 4-10 min : mesure seule, apres le verdict,
         qui ne change pas. Voir `sondeDexJeune`. */
      if (refus && sondesDex < DEX_SONDE_PAR_TOUR && t.saute && t.saute.dex
          && familleRefus(refus) === NON_INDEXE) {
        sondesDex++;
        /* Hors budget du tour (`appelsTotal` est deja compte plus haut) : une
           mesure ne doit pas retirer un examen a un autre jeton. */
        t.dexSonde = await sondeDexJeune(t);
      }
      /* La sonde des moins de 4 min : mesure seule, apres le verdict. Voir `sondeDexAge`. */
      if (refus && sondesAge < DEX_SONDE_AGE_PAR_TOUR && familleRefus(refus) === bandeAge(0)) {
        sondesAge++;
        t.dexSondeAge = await sondeDexAge(t);
      }
      /* La sonde snipe : le test de vente du Cobaye sur un candidat jeune qui a
         deja une piscine et un prix. GoPlus est aveugle sous 20 min, le Cobaye
         non. Mesure seule, apres le verdict. Voir `epreuveSnipe`. Aucun achat,
         aucun miroir : sans `ouvre`, aucun signal. */
      if (refus && capteSnipe() === 'observe' && snipesSonde < SONDE_SNIPE_PAR_TOUR
          && familleRefus(refus) === bandeAge(0) && t.pool && t.prix > 0) {
        snipesSonde++;
        /* Une mesure ne doit JAMAIS casser le tour (lecon `fini`, 12/12) : si le
           test de vente echoue, on compte l'echec et on continue. */
        try { t.snipeEpreuve = await epreuveSnipe(t); } catch (e) { compte('snipeSondeErreur'); }
      }
      noteConnu(t, refus, an.score);
      /* Achete ou refuse, il laisse une ombre : c'est de la que viendra le
         gros de l'apprentissage, et l'audit des vetos avec. */
      noteOmbre(t, an, refus, quiRefuse);
      examines.push({ t, refus, quiRefuse, an });
      const ouvert = !refus && ouvre(t);
      if (ouvert) ouvertes++;
      /* Apres le verdict, qui ne change pas : la banque papier recoit l'adresse (voir `proposeALaBanque`). */
      proposeALaBanque(t, refus, ouvert);
      suitLesNonIndexes(t, refus, ouvert);
      await dors(200);
    }

    /* ---- ET LA COLONIE SE REORGANISE ----
     * Apres avoir mesure, pas avant. */
    revoitOrdre(false);
    revoitStrategie();
    /* Apres la strategie, pas avant : le seuil et les bornes repondent a deux
       questions differentes — « quelle note exiger » et « quels jetons meritent
       d'etre notes » — et les bouger dans le meme tour ferait deux causes pour
       un seul effet. `revoitLesBornes` a son propre repos de 24 tours, ce qui
       les separe dans le temps. */
    revoitLesBornes();
    if (conseillerActif() && (E.tours % 20) === 0) await regardeLaColonie();
    engendre();
    elague();

    reprendSoumis(examines);
    E.candidats = examines.map((x) => ({
      sym: x.t.sym, addr: x.t.addr, pool: x.t.pool, minutes: Math.round(x.t.minutes),
      liq: Math.round(x.t.liq), mc: Math.round(x.t.mc), prix: x.t.prix,
      ch_m5: x.t.ch_m5, origine: x.t.origine || 'pools', appels: x.t.appels,
      score: x.an ? x.an.score : null, base: x.an ? x.an.base : null, adj: x.an ? x.an.adj : null,
      refus: x.refus, quiRefuse: x.quiRefuse,
      avis: x.an ? x.an.avis : 0, conseil: x.an ? x.an.conseil : null,
      porteurs: x.t.chaine && x.t.chaine.vu ? x.t.chaine.porteurs : null,
      top: x.t.chaine && x.t.chaine.vu ? x.t.chaine.top : null,
      chaineVue: !!(x.t.chaine && x.t.chaine.vu),
      montantsLus: !!(x.t.chaine && x.t.chaine.montantsLus),
      infra: x.t.chaine && x.t.chaine.vu ? (x.t.chaine.infra || 0) : null,
      participants: x.t.chaine && x.t.chaine.vu ? (x.t.chaine.participants || 0) : null,
      personne: !!(x.t.chaine && x.t.chaine.personne),
      foule: (x.t.chaine && x.t.chaine.foule) || null,
      transferts: x.t.chaine && x.t.chaine.vu ? x.t.chaine.transferts : null,
      goplusSait: !!(x.t.g && x.t.g.have),
      octets: (x.t.octets && x.t.octets.vu) ? { mint: x.t.octets.mint, liste: x.t.octets.liste, pause: x.t.octets.pause, frais: x.t.octets.frais } : null,
      goplusSeContredit: !!(x.t.g && x.t.g.seContredit),
      dexVu: !!(x.t.dex && x.t.dex.vu),
      liens: (x.t.dex && x.t.dex.vu) ? (x.t.dex.liens || []) : null,
      saute: x.t.saute || null,
      epreuve: x.t.epreuve || null,
      acheteurs: x.t.trades && x.t.trades.vu ? x.t.trades.acheteurs : null,
      partDuPlusGros: x.t.trades && x.t.trades.vu ? x.t.trades.partDuPlusGros : null,
      tradesVus: !!(x.t.trades && x.t.trades.vu),
    }));
    /* ---- POURQUOI ELLE N'ACHETE PAS ----
     *
     * « Regarde pourquoi le bot ne trade pas. »
     *
     * Il fallait relever l'etat a la main et compter les refus un par un pour
     * repondre. C'est exactement ce que la colonie devrait savoir dire d'elle-
     * meme : elle a les chiffres, et une machine qui s'arrete sans dire
     * laquelle de ses regles l'arrete est une machine qu'on croit cassee.
     *
     * On compte donc les refus par FAMILLE — la phrase sans ses nombres, pour
     * que « piscine de $4548 » et « piscine de $6202 » comptent ensemble — sur
     * une fenetre glissante. Quand rien ne s'ouvre pendant longtemps, l'alerte
     * nomme les trois regles qui bloquent le plus, avec leur part et le
     * reglage qui les gouverne.
     *
     * Ce qui compte ici, c'est de nommer LA regle, pas de dire « rien ne
     * passe » : trois filtres qui refusent chacun un tiers ne se corrigent pas
     * comme un seul qui refuse tout. */
    for (const x of examines) {
      if (!x.refus) continue;
      const fam = familleRefus(x.refus);
      E.refusFamilles[fam] = (E.refusFamilles[fam] || 0) + 1;
    }
    E.refusVus = (E.refusVus || 0) + examines.length;
    /* La fenetre : au-dela on oublie, sinon l'alerte parlerait d'un reglage
       change il y a deux jours. */
    if (E.refusVus > 400) {
      for (const k in E.refusFamilles) {
        E.refusFamilles[k] = Math.floor(E.refusFamilles[k] / 2);
        if (!E.refusFamilles[k]) delete E.refusFamilles[k];
      }
      E.refusVus = Math.floor(E.refusVus / 2);
    }
    E.toursSansAchat = ouvertes ? 0 : (E.toursSansAchat || 0) + 1;

    E.evites = ecartes.slice(0, 10);
    E.bandes = BANDES.map((b, i) => ({
      nom: b.nom,
      vus: examines.filter((x) => {
        let k = BANDES.findIndex((z) => x.t.minutes < z.max);
        if (k < 0) k = BANDES.length - 1;
        return k === i;
      }).length,
    }));
    E.maj = Date.now();
    E.dernierTour = Date.now();
    E.derniereErreur = null;
    sauve();
    rattrapeLeMiroir();
  } catch (e) {
    /* On DIT que la lecture a echoue. Rien n'est fabrique pour combler : sans
       prix, il n'y a ni ouverture ni reglement, et l'ecran doit le montrer
       plutot que d'afficher un etat qui aurait l'air normal. */
    E.derniereErreur = String((e && e.message) || e).slice(0, 160);
    E.dernierTour = Date.now();
    sauve();
  }
  enCours = false;
}

/* ------------------------------------------------------------------- la vue */
/* Ce que tout le monde lit, et c'est le MEME pour tout le monde. Elle porte
   desormais la STRUCTURE — le roster, l'ordre, ce qui est ne et ce qui a ete
   retire — parce que sans ca « les agents s'auto-developpent » resterait une
   phrase que personne ne peut verifier. */
function vue() {
  const agents = {};
  for (const a of E.roster) agents[a.key] = { obs: nObs(a.key), lecons: leconsDe(a.key, 3) };
  const b = methodeApprise();
  const engage = E.positions.reduce((s, p) => s + (p.mise || 0), 0);
  return {
    t: Date.now(),
    depuis: E.depuis, tours: E.tours || 0,
    maj: E.maj, dernierTour: E.dernierTour, erreur: E.derniereErreur,
    cadence: CADENCE_MS, veilleMs: VEILLE_MS,
    /* Le fil des signaux, borne : le portefeuille n'en montre qu'une
       poignee, et l'envoyer en entier a chaque lecture serait payer un
       historique que personne ne deroule. */
    signaux: (E.signaux || []).slice(0, 40),
    tresor: Math.round(E.tresor * 100) / 100, depart: DEPART,
    trades: E.trades, gains: E.gains,
    meilleur: Math.round(E.meilleur * 100) / 100, meilleurSym: E.meilleurSym,
    ouvertures: E.ouvertures,
    courbe: E.courbe.slice(-120),
    flux: E.flux.slice(0, 12),
    positions: E.positions.map((p) => {
      const x = prixFrais(p.adr);
      const r = (x > 0) ? (x - p.prix0) / p.prix0 * 100 : null;
      return { sym: p.sym, adr: p.adr, pool: p.pool, minutes: p.minutes, score: p.score,
               mcAchat: p.mcAchat === undefined ? (p.mc || null) : p.mcAchat,
               tenueRaison: p.tenueRaison || null,
               liens: p.liens || null, prolonge: p.prolonge || 0, dexVu: !!p.dexVu,
               tenuParMain: (p.tenuParMain && Date.now() < p.tenuParMain.jusqua) ? { jusqua: p.tenuParMain.jusqua, par: p.tenuParMain.par } : null,
               logo: p.logo || null,
               ouverteDepuis: Date.now() - p.t0, tenueMin: p.tenueMin,
               mise: p.mise, methode: p.methode, regime: enMots(p.regime), raisonMise: p.raisonMise,
               origine: p.origine || 'pools',
               latent: r === null ? null : Math.round(r * 10) / 10,
               /* Le latent ne porte plus que sur ce qui reste tenu : afficher
                  la mise entiere apres deux paliers vendus serait annoncer un
                  risque qu'on ne court plus. */
               gainLatent: r === null ? null
                 : Math.round(p.mise * (p.reste === undefined ? 1 : p.reste) * r) / 100,
               reste: p.reste === undefined ? 1 : Math.round(p.reste * 100) / 100,
               encaisse: Math.round((p.encaisse || 0) * 100) / 100,
               paliers: p.paliers ? Object.keys(p.paliers).length : 0,
               hautR: p.hautR === undefined ? null : Math.round(p.hautR * 10) / 10,
               /* Le prix que le miroir a paye, s'il l'a dit, et l'ecart avec
                  celui que le papier avait booke. */
               prixReel: p.prixReel || null,
               /* ---- CE QUE LE VEILLEUR A LU ----
                * La capitalisation du MOMENT, a cote de celle de l'achat : ce
                * sont les deux qu'on veut voir ensemble, et c'est leur ecart
                * qui dit quelque chose. Et l'heure de la lecture, parce qu'un
                * chiffre sans son heure ne dit pas s'il est encore vrai.
                *
                * Elle se calcule sur le MEME prix que le `latent` affiche juste
                * au-dessus (voir `capDe`) : les deux chiffres racontaient la
                * meme position avec deux sources differentes, et se
                * contredisaient de vingt pour cent. Le chiffre brut du
                * Veilleur reste a cote quand il dit autre chose. */
               mcMaintenant: capDe(p, x) > 0 ? Math.round(capDe(p, x))
                 : (p.mcVeille === undefined ? null : Math.round(p.mcVeille)),
               mcSource: (p.mcVeille === undefined) ? null
                 : ((capQuiDiverge(p, x, p.mcVeille) || {}).mc || null),
               veilleT: p.veilleT || 0,
               prixVu: dernierPrix[p.adr] ? dernierPrix[p.adr].t : 0 };
    }),
    candidats: E.candidats,
    evites: E.evites || [],
    bandes: E.bandes || [],
    suites: (E.suites || []).map((s) => ({ sym: s.sym, rSortie: s.rSortie, echeance: s.echeance })),
    ombres: { enAttente: (E.ombres || []).length, jugees: E.compteurs.ombresJugees || 0,
              relues: E.compteurs.ombresDeSecours || 0, muettes: E.compteurs.ombreMuette || 0,
              disparues: E.compteurs.ombreDisparue || 0,
              /* Rejoues contre gardes : l'ecart entre les deux est ce qui a
                 cache deux fuites pendant des semaines. */
              rejeux: rejeuxBilan() },
    /* Les portefeuilles juges au resultat des jetons qu'ils avaient achetes avant le regard. */
    portefeuilles: PF.resume(),
    /* Le fond que toute case se compare a : sans lui a l'ecran, un
       ajustement de zero se lirait comme « rien appris ». */
    base: E.base && E.base.n > 0
      ? { n: Math.round(E.base.n * 10) / 10, moyenne: Math.round(E.base.s / E.base.n * 10) / 10,
          actif: baseCourante() !== 0 }
      : null,
    audit: auditDesRefus(),
    /* ---- L'AUDIT ENTIER, PAS SEULEMENT LES 25 LIGNES QUI MONTENT LE PLUS ----
     * `audit` (auditDesRefus) coupe a 25 et trie par part de montees : les
     * lignes qui PROTEGENT (part de montees sous la reference : « no public
     * presence at all », « pool below the buy floor », baleine 70-90…) sont
     * invisibles, alors que ce sont elles qui justifient les refus. On expose
     * ici la liste COMPLETE (les decisions lisent deja auditComplet via
     * auditPourDecider) pour que releve.js et l'analyse puissent lire ce qui
     * protege, pas seulement ce qui coute. Observation : aucune decision ne
     * change, c'est le meme auditComplet, expose en entier (22/10/2026). */
    auditEntier: auditComplet(),
    /* L'audit par regime de marche BTC (22/10/2026) : part de montees de chaque
       ligne selon btc24h/btc7d, contre la reference du MEME regime. Observation. */
    auditRegime: auditRegimeVue(),
    /* Mesure de la regle -95 avant de la toucher (22/10/2026) : a l'oubli des
       ombres, la distribution des silences accumules (voir `noteOubli`). */
    oubliHist: E.oubliHist || null,
    /* Le signal du brief (15/10) : sa ligne d'audit, a cote de la reference,
       hors de `audit` (ce n'est pas un refus : la page la lirait comme une
       regle). Voir `smartVue`. */
    smartSignal: smartVue(),
    agentlife: (() => { try { return etatAgentlife ? etatAgentlife() : null; } catch (e) { return null; } })(),
    /* La lecture de chaine des positions (17/10) : son audit, a part de
       `audit` pour la meme raison — ce n'est pas un refus. */
    prixChaine: PRIX_CHAINE.vue(nomNoeudPrixChaine()),
    pousses: { pons: poussesPour('pons', PONS_PAR_TOUR), hood: poussesPour('hood', PADS_PAR_TOUR), secretpad: poussesPour('secretpad', PADS_PAR_TOUR) },
    traits: classementDesTraits().slice(0, 12),
    horizons: HORIZONS, horizonRef: HORIZON_REF,
    jalons: E.compteurs.jalons || 0,
    surveillance: surveilles(),
    /* Les canaux Telegram surveilles : ce qu'on y lit, ce qu'on en tire, et le
       verdict de la colonie sur chaque jeton propose (sa memoire, rien d'autre). */
    telegram: (() => {
      const v = tgCanal.vue();
      v.trouvailles = v.trouvailles.map((x) => {
        const c = E.connus[x.addr];
        return Object.assign({}, x, c ? { sym: c.sym || null, verdict: c.verdict || null, note: c.note, liq: c.liq || 0 } : {});
      });
      return v;
    })(),
    connus: Object.keys(E.connus).length,
    bannis: Object.keys(E.connus).filter((k) => E.connus[k].permanent).length,
    compteurs: E.compteurs,
    /* ---- LA STRUCTURE, TELLE QU'ELLE EST MAINTENANT ---- */
    roster: E.roster.map((a) => ({
      key: a.key, nom: a.nom, emoji: a.emoji, couleur: a.couleur, role: a.role,
      mission: a.mission, ordre: a.ordre || 0, parent: a.parent || null, ne: a.ne || 0,
      traits: (a.traits || []).map(nomTrait),
      cout: coutDe(a, null),
      vus: E.compteurs[a.key + 'Vu'] || 0, bloques: E.compteurs[a.key + 'Bloque'] || 0,
    })),
    ordreRevu: E.ordreRevu || 0,
    /* Huit lignes, dont trois d'observation au plus : sans cette borne, une
       colonie qui a engendre un agent et revu son ordre affichait huit
       reformulations d'un modele et rien de ce qu'elle avait fait. */
    journalStructure: journalPublie(8, 3),
    agents,
    /* ---- LE BANQUIER ---- */
    banque: {
      /* Le regime est une case de memoire, comme celles des agents : il sort
         par la table des mots et reste ecrit en francais dans l'etat. */
      methode: b.methode, appris: !!b.appris, regime: enMots(b.regime),
      serie: E.banque.serie || 0, pic: Math.round((E.banque.pic || DEPART) * 100) / 100,
      engage: Math.round(engage * 100) / 100,
      partMax: MISE_PART_MAX, expoMax: EXPO_PART_MAX, plancher: PLANCHER, miseMin: MISE_MIN,
      arret: E.banque.arret || null,
      prochaine: E.tresor >= PLANCHER ? miseDe(SEUIL + 15) : null,
      releve: METHODES.map((m) => {
        const l = [];
        for (const cle in E.banque.memoire) {
          if (cle.indexOf(m + '|') !== 0) continue;
          const c = E.banque.memoire[cle];
          l.push({ regime: enMots(cle.split('|')[1]), n: c.n, moyenne: Math.round(c.s / c.n * 10) / 10 });
        }
        return { methode: m, par: l };
      }).filter((x) => x.par.length),
    },
    tenue: tenueApprise(),
    /* ---- VEND-ON TROP TOT ? ----
       Le chiffre existait a chaque sortie et n'etait agrege nulle part. */
    verdicts: verdictsDesSorties(),
    verdictsPaliers: verdictsDesPaliers(),
    /* ---- LE CARNET : CE QUE CHAQUE TRADE A VRAIMENT FAIT ----
       Les compteurs disaient combien de trades ; le carnet dit lesquels. */
    /* ---- LE CARNET NET DE L'ALLER-RETOUR ---- voir `carnetNet` */
    carnetNet: carnetNet(),
    carnet: Object.assign(carnetBilan(), {
      /* Les 300 dernieres lignes, telles quelles : une moyenne qu'on ne
         peut pas verifier ligne a ligne n'est pas une mesure. */
      lignes: (E.carnet || []).slice(0, 300) }),
    /* ---- LE CONTEXTE DE MARCHE BTC/ETH (22/10/2026) ---- la serie horaire, le rattrapage, le
       regime COURANT (marche_contexte.vue) ; les decoupages du carnet par ce contexte sont dans
       `carnet` et `carnetNet`. Null sans fournisseur. */
    marche: (() => { try { const M = marcheCourant(); return M && typeof M.vue === 'function' ? M.vue() : null; } catch (e) { return null; } })(),
    /* ---- CE QUE LE MIROIR A VRAIMENT PAYE, CONTRE CE QUE LE PAPIER AVAIT BOOKE ----
       Voir `entreeReelle`. */
    entree: ecartEntree(),
    entreeDevis: ecartEntreeDevis(),
    /* ---- CE QUE LE PRIX BOUGE ENTRE LE FLUX ET L'ACHAT ----
       Le papier achetait au prix du debut de tour ; le miroir, minutes plus
       tard, au prix du moment. Voir `noteDerive`. */
    derive: deriveDuPrix(),
    /* ---- CE QUE LE MIROIR A VRAIMENT TOUCHE ----
       Le papier ne signe rien, donc il ne peut pas connaitre le gaz ni le
       glissement. Celui qui les paie les dit. */
    reel: coutReel(),
    /* Ce que la regle de frottement a retenu : le seul endroit ou l'argent
       reel s'abstient alors que le papier achete. */
    frottement: frottementBilan(),
    /* ---- POURQUOI LE MIROIR NE SUIT PAS ----
       Rapport du 27 septembre 2026 : 12 achats envoyes en 3 jours, 1 suivi.
       Les devis de la colonie par motif d'echec, et ce que chaque portefeuille
       a fait de chaque achat envoye (miroir.js, `suiviStats`). */
    devis: devisBilan(),
    suiviMiroir: suiviDuMiroir(),
    /* Ce que DexScreener sait des 4-10 min refuses « not indexed », et ce
       qu'ils deviennent (rapport du 27/09, proposition 4). */
    nonIndexe: nonIndexeBilan(),
    sondeAge: sondeAgeBilan(),
    sondeSnipe: sondeSnipeBilan(),
    /* Le rachat a 1,5 fois et plus de l'entree la plus basse (18/10) : reglage, refus, ligne contre la reference. */
    rentree: rentreeBilan(),
    /* ---- LES JEUX DE REGLES QUI COURENT EN PARALLELE ----
       Ils ne tradent rien : ils rejouent les memes ombres et disent ce qu'ils
       auraient rendu. C'est ce qui remplace seize trades mesures a la main par
       des centaines. */
    bancs: bancsDEssai(),
    /* ---- LE BANC, APPARIE ET NET ---- voir `bancMesure` */
    bancMesure: bancMesure(),
    /* ---- LES PONTS DU MIROIR ----
       La liste des monnaies qu'il sait franchir, et ce qu'il a mesure de
       chacune : c'est ce qui dit, a l'ecran, pourquoi une paire cotee en USDG
       est achetable et une paire cotee en GLD ne l'est pas. */
    ponts: miroir && typeof miroir.pontsVus === 'function'
      ? { liste: Array.isArray(miroir.PONTS) ? miroir.PONTS : [], vus: miroir.pontsVus() } : null,
    /* ---- LES SERVICES, ET CEUX QUI NE MARCHENT PAS ---- */
    services: Object.keys(SERVICES).map((k) => {
      const s = E.services[k] || { essais: 0, reussites: 0, dernier: 0, dernierEchec: null };
      return { cle: k, nom: SERVICES[k].nom, quoi: SERVICES[k].quoi, cout: SERVICES[k].cout,
               essais: s.essais, reussites: s.reussites, dernier: s.dernier,
               dernierEchec: s.dernierEchec };
    }),
    /* ---- CE QUE LA COLONIE S'EST REGLE A ELLE-MEME ----
       Avec les butees ecrites dans le code, a cote : une borne apprise qu'on
       montre sans son plafond se lit comme une borne sans plafond. */
    bornes: Object.keys(BORNES).map((k) => ({
      cle: k, valeur: borne(k), min: BORNES[k].min, max: BORNES[k].max,
      appris: typeof (E.bornes || {})[k] === 'number',
    })),
    abandons: partAbandons(),
    horsService: HORS_SERVICE,
    coingecko: { cle: !!cleCoingecko(), porte: cgPorte || 'not probed yet',
                 echecs: cgEchecs, sonde: cgSondeT || null, credits: budgetCg() },
    rpcCle: { pose: !!(process.env.DRPC_API_KEY || '').trim(),
              plage: noeuds._cle ? noeuds._cle.plageLogs : null },
    /* ---- CHAQUE NOEUD, SA FENETRE DE BLOCS APPRISE, SES VRAIS MESSAGES ----
       Rapport du 27/09, proposition 7 : on ne savait pas quelle plage Alchemy
       avait apprise, ni quelle phrase il rendait. `fenetre` : les
       `NOEUDS_FENETRE_H` dernieres heures, datees ; `foule` : les « trop de
       transferts » comptes comme des reponses. */
    noeuds: (() => {
      const fen = noeudsSurFenetre(NOEUDS_FENETRE_H);
      return noeuds().map((n) => {
        const sv = E.services[n.cle] || {};
        return { cle: n.cle, plageLogs: n.plageLogs, sansMethode: Object.keys(n.sansMethode || {}),
                 horsRotation: noeudMort(n),
                 fenetre: fen[n.cle] || { essais: 0, reussites: 0, foule: 0 }, heures: NOEUDS_FENETRE_H,
                 dernierEchec: sv.dernierEchecComplet || sv.dernierEchec || null,
                 messages: sv.messages || {} };
      });
    })(),
    goplus: { identifie: goplusIdentifie(), jeton: !!goplusJeton.valeur,
              moitie: !!process.env.GOPLUS_APP_KEY !== !!process.env.GOPLUS_APP_SECRET,
              /* Le code du corps, par valeur (27/09) : seul 1 est une reussite. */
              codes: (() => { const o = {}; for (const k in (E.compteurs || {})) if (/^goplusCode_/.test(k)) o[k.slice(11)] = E.compteurs[k]; return o; })(),
              erreurs: (E.compteurs || {}).goplusErreur || 0 },
    conseiller: { actif: conseillerActif(), modele: CONSEIL_MODELE,
                  poids: CONSEIL_POIDS, parTour: CONSEIL_MAX_PAR_TOUR,
                  rendus: E.compteurs.conseilRendu || 0,
                  /* Ce qu'il a VALU : sans cette ligne, lui donner plus de
                     poids ou un modele plus cher serait un pari. */
                  audit: auditConseil() },
    seuil: seuilCourant(), seuilDepart: SEUIL, ageMax: AGE_MAX_MIN,
    /* Ce que l'observation admet, pour que le plafond soit jugeable. */
    quotaJeune: (function(){ const t = trancheJeuneOuverte();
    return { parTour: QUOTA_JEUNE_PAR_TOUR, minObs: QUOTA_JEUNE_MIN_OBS, tranche: t,
             pris: (E.compteurs && E.compteurs.quotaJeune) || 0 }; })(),
  observation: { parTour: OBS_PAR_TOUR, ageMax: OBS_AGE_MAX_MIN,
                   vus: (E.compteurs || {}).observeVieux || 0 },
    sociauxExiges: sociauxExiges(),
    /* Les reglages qui decident ce qu'on achete et comment on en sort. Une
       borne qu'on ne voit pas ne peut pas etre discutee. */
    planchers: planchers(),
    echelle: echelle(),
    derniers: (E.derniers || []).slice(-20),
    alertes: alertes(),
  };
}

/* Une remise a zero volontaire, pour le jour ou il en faudra une autre. Elle
   garde une copie de ce qu'elle jette : effacer sans copie est irreversible, et
   une remise a zero se demande rarement deux fois de suite par hasard. */
function remiseAZero(pourquoi) {
  try {
    fs.writeFileSync(FICHIER + '.' + Date.now() + '.abandonne', JSON.stringify(E));
  } catch (e) { /* pas de copie possible : on continue quand meme */ }
  const avant = E.tresor;
  E = etatNeuf();
  E.journalStructure = [{ t: Date.now(), quoi: 'remise', chiffres: null,
    txt: 'Reset requested' + (pourquoi ? ': ' + String(pourquoi).slice(0, 120) : '')
       + '. Tresorerie avant : $' + Math.round(avant) + '.' }];
  for (const k of Object.keys(dernierPrix)) delete dernierPrix[k];
  for (const c of Object.keys(CACHE)) for (const k of Object.keys(CACHE[c])) delete CACHE[c][k];
  sauve();
  return true;
}

/* ==========================================================================
 * LA LECTURE DE CHAINE DES POSITIONS OUVERTES (17/10/2026) — OBSERVATION SEULE
 *
 * Voir prix_chaine.js pour la mesure et la conversion. Eteinte par defaut ;
 * COLONIE_PRIX_CHAINE=observe l'allume. Elle rejoue les regles de sortie de
 * CE fichier (coupe, paliers, arret suiveur, gain pris), jamais recopiees, sur
 * une copie des champs de la position, et ne ferme rien.
 *
 * Le noeud : celui de tete de la colonie (RPC_SECOURS quand il est pose — un
 * debit qui nous appartient —, sinon le noeud officiel), lu par ses propres
 * appels : ni l'espacement `n.dernier` du tour, ni le releve `E.services` ne
 * bougent, sinon une mesure changerait la rotation des noeuds qu'elle mesure.
 * Les journaux v4 (une lecture par position) vont au noeud officiel, qui sert
 * dix millions de blocs (mesure du 17/10).
 * ======================================================================== */
const PRIX_CHAINE = require('./prix_chaine').cree({
  env: process.env,
  etat: () => E,
  positions: () => E.positions || [],
  regles: { danger: dangerSentinelle, suiveur: arretSuiveur, paliers: paliersFranchis, prise: avisDePrise,
            min: REND_MIN, max: REND_MAX },
  noeud: () => { const l = noeuds(); return l.filter((n) => !noeudMort(n))[0] || l[0]; },
  noeudJournaux: () => NOEUD_OFFICIEL,
});
/* Le nom du noeud, jamais son adresse : celle de RPC_SECOURS porte la cle. */
function nomNoeudPrixChaine() {
  const l = noeuds(); const n = l.filter((x) => !noeudMort(x))[0] || l[0];
  if (!n) return null;
  return n.cle === 'chaine' ? 'official public node' : n.cle === 'chaine2' ? SECOURS_NOM : 'keyed dRPC node';
}

let minuteur = null;
/* ==========================================================================
 * LE VEILLEUR : REGARDER SOUVENT, NE RIEN DECIDER
 *
 * Il relit les positions ouvertes sur DexScreener a sa propre cadence, plus
 * rapide que le tour. Trois precautions, et chacune a sa raison :
 *
 *   — il ne touche a RIEN d'autre que `prixVeille`, `mcVeille` et l'heure.
 *     Ni ouverture, ni vente, ni apprentissage. Le jour ou un bug le fait
 *     tourner deux fois trop vite, le pire qu'il puisse faire est de lire.
 *
 *   — il ecrit dans `dernierPrix`, la meme reserve que le tour : la
 *     Sentinelle et l'echelle de sortie profitent donc d'un prix plus frais
 *     sans qu'on ait touche a leur code.
 *
 *   — il passe par `lisDex`, qui a son propre cache : demander plus souvent
 *     que le cache ne rendrait pas un chiffre plus frais, seulement des
 *     appels perdus. Sa cadence est donc calee SUR ce cache, pas dessous.
 * ======================================================================== */
const VEILLE_MS = nEnv('VEILLE_MS', 45000);

async function veille() {
  const ouvertes = (E.positions || []).filter((p) => p && p.adr);
  if (!ouvertes.length) return 0;
  let n = 0, coupes = 0;
  for (const p of ouvertes) {
    try {
      /* Cache contourne : un veilleur qui lit toutes les quarante-cinq
         secondes a travers un cache de dix minutes ne veille rien. */
      const d = await lisDex(p.adr, { frais: true });
      if (!d || !d.vu || !(d.prix > 0)) continue;
      /* La reserve commune : ce que le reste de la colonie lit deja. */
      dernierPrix[p.adr] = { p: d.prix, t: Date.now() };
      p.prixVeille = d.prix;
      /* La capitalisation du MOMENT. Celle de l'achat reste a cote, sous
         `mcAchat` : c'est la comparaison des deux qui dit quelque chose, et
         ecraser l'une par l'autre effacerait le point de depart. */
      if (d.mc > 0) p.mcVeille = d.mc;
      p.veillePiscineAutre = !!d.autrePiscine;
      p.veilleT = Date.now();
      n++;
      /* ---- LA SEULE DECISION QU'IL PRENNE : LA COUPE DE SECURITE ----
       * Le Veilleur ne juge rien et ne vend pas sur ce qu'il apprend — mais
       * la coupe de la Sentinelle n'est pas une decision apprise, c'est un
       * garde-fou ecrit dans le code. Entre deux tours, deux minutes et demie
       * passent ; sur cette chaine, une piscine se vide en une. Les positions
       * fermaient a -54, -62, -72, -82, -92 % parce que la premiere lecture
       * apres la chute etait celle du tour suivant. Le Veilleur, lui, lit
       * toutes les quarante-cinq secondes : c'est a lui de tirer le frein. */
      /* ---- ET QUAND SA PISCINE N'EST PLUS SERVIE ----
       * On le DIT, une fois, parce qu'un prix venu d'une autre piscine ne dit
       * plus ce que la position vaut. Mais on ne desarme rien : une piscine qui
       * disparait de DexScreener, c'est le plus souvent une piscine qu'on vient
       * de vider — le moment ou la coupe sert le plus. Refuser de couper la
       * serait garder une position rugee pour une raison de forme. */
      if (d.autrePiscine && !p.ditPiscine) {
        p.ditPiscine = true;
        E.flux.unshift({ sym: p.sym, pool: p.pool, tag: 'open', cls: 'n', t: Date.now(),
          txt: 'Its own pool is no longer listed: this price comes from another pool of the same token. '
             + 'The mirror sells in the pool it bought in, so read the number with that in mind' });
      }
      const danger = dangerSentinelle(p, { prix: d.prix, liq: d.liq || 0 });
      if (danger) {
        p.vuPar = casSentinelle(p, { prix: d.prix, liq: d.liq || 0 });
        /* ---- ELLE AUSSI LAISSE UNE SUITE ----
         * 16 septembre : 23 coupes dans le carnet, 22 tirees par le Veilleur,
         * et UNE seule sortie « sol coupe » jugee. La coupe qui fait toute la
         * perte etait la seule qu'on ne relisait pas trente minutes apres. */
        const now = Date.now();
        noteSuite(p, d.prix, (d.prix - p.prix0) / p.prix0 * 100, { sortie: 'sol coupe' }, now, now + HORIZON_REF * 60000);
        ferme(p, d.prix, Date.now(), { par: 'sentinelle', raison: danger + ' — caught by the 45 s watch',
                                       cote: { mc: d.mc || 0, src: 'DexScreener', lu: Date.now() } });
        E.positions = (E.positions || []).filter((q) => q !== p);
        compte('veilleCoupe');
        coupes++;
      }
    } catch (e) { /* une lecture ratee ne change rien : l'ancienne valeur tient */ }
    await dors(120);
  }
  if (n || coupes) { compte('veilles'); sauve(); }
  return n;
}
let veilleur = null;

function demarre() {
  charge();
  if (!E.butees) E.butees = buteesDuCode();
  /* Ce que les noeuds ont deja refuse de servir : on le remet en place AVANT
     le premier tour, sinon le tour du demarrage repaie les memes refus. */
  reprendSansMethode();
  if (minuteur) return;
  /* Un premier tour tout de suite, puis la cadence. Au demarrage du serveur,
     les positions en cours se reglent au prix du moment — le temps ecoule est
     du temps reel, meme si personne ne regardait. */
  tour();
  minuteur = setInterval(tour, CADENCE_MS);
  if (minuteur.unref) minuteur.unref();
  /* Le Veilleur tourne a part. Le mettre dans le tour l'aurait cale sur la
     cadence du tour, ce qui est exactement le probleme qu'il repare. */
  veilleur = setInterval(() => { veille().catch(() => {}); }, VEILLE_MS);
  if (veilleur.unref) veilleur.unref();
  /* La lecture de chaine, seulement sur COLONIE_PRIX_CHAINE=observe. */
  if (PRIX_CHAINE.demarre()) console.log('[ai] lecture de chaine des positions : observe, toutes les '
    + PRIX_CHAINE.reglages().ms + ' ms, ' + PRIX_CHAINE.reglages().maxMin + ' appels/min au plus');
}
function arrete() {
  if (minuteur) { clearInterval(minuteur); minuteur = null; }
  if (veilleur) { clearInterval(veilleur); veilleur = null; }
  PRIX_CHAINE.arrete();
}

module.exports = {
  portefeuilles: PF,
  sondeDexAge, sondeAgeBilan, noteSondeAge, SONDE_AGE_LIGNES, DEX_SONDE_AGE_PAR_TOUR,
  epreuveSnipe, sondeSnipeBilan, noteSondeSnipe, SONDE_SNIPE_LIGNES, SONDE_SNIPE_PAR_TOUR, capteSnipe,
  vetoRentree, rentreeMax, rentreeBilan, noteEntreeFaite, oublieLesVieillesEntrees, prixDEntree,
  RENTREE_DEFAUT, RENTREE_GARDE_MS, RENTREE_FAMILLE,
  soumets, soumissions, etatSoumission, SOUMIS, SOUMIS_PAR_TOUR, SOUMIS_FILE_MAX, SOUMIS_PAR_JOUR, SOUMIS_ESSAIS,
  budgetCg, cleDansLeBudget,
  /* 22/10 : marche_contexte debite ses lectures par la cle du MEME compteur mensuel (720 + 2 appels, 0,72 %) */
  debiteCg: () => { creditsCg().n++; },
  fournisseurMarche, carnetBilan, carnetNet,
  /* La reference « achete ou retenu », pour l'observateur de courbe precoce (23/10) :
     il compare ses lignes a ce qu'on achete reellement, en LECTURE SEULE. */
  referenceAudit: () => { try { const t = auditComplet(); return t.find((x) => x.cle === 'achete ou retenu') || null; } catch (e) { return null; } },
  epreuveDeSortie,
  demarre, arrete, vue, tour, charge, sauve, reprendSansMethode, veille,
  poseMiroir, poseBanquePapier, _brasColonie: brasColonie, BRAS_COLONIE, _suitLeMiroir: suitLeMiroir, _partDuBanquier: partDuBanquier, MIROIR_PART_MAX,
  motifDevisRate, devisManquant, devisBilan, suiviDuMiroir, DEVIS_MOTIFS,
  fouleDe, noeudsSurFenetre, noteNoeudDate, NOEUDS_FENETRE_H,
  bandeBaleine, trancheBaleineDe, etatDuRegard, BALEINE_TRANCHES,
  sondeDexJeune, suitLesNonIndexes, nonIndexeBilan, DEX_SONDE_PAR_TOUR, NON_INDEXE, changeUnPlancher, estUneTranche,
  _signal: signal, _texteSignal: texteSignal, _ferme: ferme, _lienDex: lienDex,
  _poseTg: (x) => { tg = x; },
  _lisGoplus: lisGoplus, _goplusSilences: GOPLUS_SILENCES, _cacheGoplus: () => CACHE.goplus,
  _noteAudit: noteAudit, _auditDesRefus: auditDesRefus, _auditDeFamille: auditDeFamille, OMBRES_MAX,
  auditComplet, auditPourDecider, audit7, noteSansLecture, AUDIT7_MIN, AUDIT7_JOURS,
  noteAuditConseil, auditConseil, CONSEIL_ECHEANCES, CONSEIL_AUDIT_MIN, CONSEIL_SEPARE,
  esperanceDeLaCase, frottementRefuse, CASE_ESPERANCE_TRAIT, frottementBilan, noteCoutCase, coutCelluleDe,
  rejeuxBilan, rejoueLOmbre, noteAuditStrat,
  trancheJeuneOuverte, quotaJeunePrend, QUOTA_JEUNE_PAR_TOUR, QUOTA_JEUNE_MIN_OBS,
  _familleRefus: familleRefus, _regroupeAudit: regroupeAudit, bandeAge, bandeSousLaBorne, AGE_BANDES, _noeudMort: noeudMort,
  _journal: journal, _journalPublie: journalPublie, _memeRegard: memeRegard,
  /* exposes pour l'essai : ce sont eux qui portent les regles */
  scoreBase, analyse, traitsDe, tenueApprise, leconsDe, apprendAgent, ajustementAgent, ecartType,
  apprendBase, baseCourante, BASE_MIN_OBS, centreLesNotes,
  secoursOmbres, OMBRES_SECOURS_PAR_TOUR, noteSuivi, SUIVIS_FENETRE, cibleDeVente,
  noteVendu, REACHAT_REPOS_MIN,
  caseNonLue, CASES_NON_LUES, TRAITS, MEMOIRE_DEMIVIE_J, SURV_MAX, fane,
  enMots, MOTS,
  regle, ouvre, ferme, etatNeuf, litTrait, besoinsDe, coutDe, gardesEnOrdre, piscineMorte,
  rendementVendable, bancsDEssai, noteVariante, VARIANTES, MISE_OMBRE, OMBRE_LIQ_MORTE,
  seuilsAudit, refMontes, REF_PROTEGE, auditDe, SANS_ACHAT_DESSERRE, recadreLesBornes, buteesDuCode, BUTEES_AVANT,
  deriveDuPrix, noteDerive, DERIVE_MAX,
  noteCarnet, bancMesure, noteBancSerie, BANC_SERIE_MAX, rythmeSilence, RYTHME_JOURS, RYTHME_ASSEZ, carnetBilan, carnetNet, barreNet, NET_CASE_MIN, bilanReel, ecartParAllerRetour, REEL_ASSEZ_TRANCHE, notePalierSuite, regleLesPaliers, verdictsDesPaliers, bilanDe, CARNET_MAX, CARNET_TENUES, CARNET_ALLER_RETOUR, CARNET_LIQ, CARNET_MC, ALLER_RETOUR_MAX, coutAllerRetour,
  TENUES, TENUE_EXPLORE, tenueAExplorer, cestUnTourDExploration,
  verdictsDesSorties, noteVerdictSortie,
  executionReelle, coutReel, entreeReelle, ecartEntree, ENTREE_RATIO_MIN, ENTREE_RATIO_MAX,
  capDe, offreDe, capQuiDiverge,
  tiensParMain, fermeParMain, TENUE_MAIN_MAX,
  miseDe, methodeApprise, banquierApprend, regime, statsRendement,
  revoitOrdre, engendre, elague, doitExaminer, noteConnu, surveilles,
  revoitStrategie, seuilCourant, partRefus, REFUS_AVEUGLE,
  revoitLesBornes, borne, BORNES, partAbandons, noteResultat, alertes, remiseAZero, nObs, parBandes, BANDES,
  releve, recents, JOUR_MS, TTL_GOPLUS_MUET, coteEnEth, pairesEthSeules, EXAMENS_TOUR,
  scanJeton, caseApprise, lisPons, annotePons, PONS_URL, PONS_PAR_TOUR, poussesPour, POUSSE_MIN_OBS, lisPiscine, lisCode, exposeUn, SELECTEURS,
  rejoue, cleAudit, noteAuditStrat, CHUTE_COUPE, HORIZON_REF,
  sourceEndormie, SOMMEIL_APRES, SOMMEIL_MS, lisSecretpad, lisHood, annotePads, poussePads, SECRETPAD_LANCEUR, SUJET_SECRETPAD_LANCE, HOOD_URL, PADS_PAR_TOUR,
  casSentinelle, dangerSentinelle, veutProlonger, casPromoteur, prixFrais, posePrix,
  veutPrendre, avisDePrise, casSortie, noteSuite, regleLesSuites, GAIN_EXPLORE,
  prixChaine: PRIX_CHAINE, paliersFranchis, regleDeSortie,
  noteOmbre, regleLesOmbres, auditDesRefus, OMBRE_TENUE_MIN, OMBRE_DISPARUE, OMBRE_SILENCES,
  noteProfil, courbeDe, horizonPour, informationDe, classementDesTraits,
  vetoOracle, vetoScout, vetoWarden, vetoWhale, vetoWhisper, VETOS, sociauxMin, volaMax,
  REFUS_AGE, REFUS_DEFINITIFS,
  sociauxExiges, SOCIAUX_DEFAUT, simuleVente, vetoCobaye, litLp,
  planchers, echelle, joueEchelle, arretSuiveur, vendUneTranche, reprises,
  abandonDelai, abandonneLesPerdues,
  HORIZONS, HORIZON_REF, PROFIL_MIN_OBS, jalonValable,
  lisTrades, lisFluxDex, jetonDepuisDex, rassemble,
  sondeCoingecko, jsonGT, cleCoingecko, goplusEntetes, goplusIdentifie, noeuds, peutRepondre,
  _jeton: () => goplusJeton, _posejeton: (j) => { goplusJeton = j; },
  _porte: () => cgPorte,
  /* `t` permet a un essai de placer la derniere sonde dans le passe, pour
     verifier le re-sondage sans attendre dix minutes. */
  _poseporte: (p, t) => { cgPorte = p; cgEchecs = 0; cgSondeT = t === undefined ? Date.now() : t; },
  sondeCoingecko, _echecsCg: () => cgEchecs, CG_RESONDE_ECHECS, CG_RESONDE_MS,
  FICHIER, SEUIL, AGE_MAX_MIN, MISE, DEPART, METHODES, SERVICES, HORS_SERVICE,
  OBS_PAR_TOUR, OBS_AGE_MAX_MIN,
  MISE_MIN, MISE_PART_MAX, EXPO_PART_MAX, PLANCHER, ENFANTS_MAX,
  ECART_TYPE_BRUIT, VARIANCE_MIN_OBS, ROSTER_DEPART, REORDONNABLES,
  VERSION_ETAT, SEUIL_MIN, SEUIL_MAX, REND_MAX, REND_MIN, CHUTE_COUPE, AGE_PRIX_MAX,
  SANS_ACHAT_DESSERRE,
  entreeDevisee, ecartEntreeDevis, lisPiscine,
  signalSmart, fournisseurPrixCourbe, fournisseurAgentlife, smartLigneDe, mesureSourceSmart, SMART_LIGNES_V2, faitsPourSmart, prendLesSignauxSmart, secoursSmart, regleLesSmart, smartVue, smartPorte, smartMode, smartLigne, rendementVendablePur,
  SMART_ACHAT_MIN_OBS, SMART_LIGNES, SMART_PAR_TOUR,
  _etat: () => E, _pose: (x) => { E = x; }, _cache: CACHE, _prix: dernierPrix, _rpc: rpc, _lisChaine: lisChaine,
};
