'use strict';
/* ==================================================================
 * SWOGE AI CHAT — un chat façon ChatGPT / Claude / Perplexity, payé à la
 * requête sur le solde de jeu
 * ==================================================================
 *
 * « Une interface comme ChatGPT, comme Claude, un Perplexity avec tous les
 * modèles d'IA dispo, payable à la requête. » Ce fichier est la partie qui
 * peut PERDRE de l'argent — le reste (la page, le fournisseur) ne fait que
 * montrer et transporter. Trois règles, dans l'ordre :
 *
 *   1. ON NE FACTURE JAMAIS SOUS LE COÛT. Le prix d'un modèle est ancré sur
 *      ce que le fournisseur nous facture, par jeton, en USD (grille publique
 *      Anthropic, relevée le 24 septembre 2026). Avant l'appel, on RÉSERVE sur
 *      le solde le pire cas (entrée plafonnée + max_tokens + recherches) ;
 *      après, on facture le coût RÉEL lu dans `usage`, fois la marge, et on
 *      rend le reste. Une requête ne peut donc pas coûter plus que ce qu'on a
 *      bloqué, et le joueur ne paie que ce qu'il a consommé.
 *
 *   2. LE COURS DU $SWOGE EST LU DU CÔTÉ DE LA MAISON. La piscine est mince
 *      (~14 k$ le 24 sept.) : pomper le cours une minute ferait payer moins
 *      de jetons. On convertit donc au PLUS BAS du cours du moment et de la
 *      médiane des dernières lectures — le côté prudent pour la maison.
 *
 *   3. UN ÉCHEC DU FOURNISSEUR NE COÛTE RIEN AU JOUEUR. Réservé, puis rendu
 *      en entier si l'appel échoue avant d'avoir produit quoi que ce soit.
 *
 * Tout ce qui touche au solde passe par `deps.solde` (le jeu), et n'agit que
 * sur l'adresse de la session — jamais sur une adresse venue du message.
 * Le fournisseur est injecté aussi : l'essai le remplace par un faux, sans
 * réseau ni clé. Le jeton $SWOGEAI n'existe pas encore ; quand il sera créé,
 * c'est la monnaie de `deps.solde` qui changera, pas cette logique. */

const studio = require('./studio');
const config = require('./config');

/* ---- LES MODÈLES ----
 * Prix par million de jetons (entrée / sortie), grille Anthropic publique,
 * relevée le 24 septembre 2026. `recherche` : la version de l'outil web
 * search que le modèle accepte (la version à filtrage dynamique n'existe que
 * sur Opus 5.x et Sonnet 5 ; on garde la version de base ailleurs).
 * `maxTokens` borne la sortie, réflexion comprise : c'est ce qui rend le pire
 * cas calculable. Textes montrés aux joueurs : en anglais. */
const MODELES = [
  { id: 'opus-5-5', nom: 'Opus 5.5', api: 'claude-opus-5-5', fournisseur: 'anthropic',
    entree: 4, sortie: 20, maxTokens: 8000, recherche: 'web_search_20260209', effort: true,
    note: 'Most capable for ambitious work' },
  { id: 'fable-5-1', nom: 'Fable 5.1', api: 'claude-fable-5-1', fournisseur: 'anthropic',
    entree: 10, sortie: 50, maxTokens: 8000, recherche: 'web_search_20250305', effort: true,
    repli: 'claude-opus-4-8', note: 'For your hardest problems' },
  { id: 'sonnet-5', nom: 'Sonnet 5', api: 'claude-sonnet-5', fournisseur: 'anthropic',
    entree: 2, sortie: 10, maxTokens: 6000, recherche: 'web_search_20260209', effort: true,
    note: 'Best for everyday tasks' },
  { id: 'haiku-4-5', nom: 'Haiku 4.5', api: 'claude-haiku-4-5', fournisseur: 'anthropic',
    entree: 1, sortie: 5, maxTokens: 4000, recherche: 'web_search_20250305', effort: false,
    note: 'Fastest for quick answers' },
  /* ---- CHATGPT ET GROK, ajoutés le 26 septembre 2026 (studio_compat.js) ----
   * Prix par million de jetons relus le même jour : grille OpenAI (standard)
   * et table des modèles xAI (contexte < 200 k — l'historique est borné à
   * 24 000 caractères, on n'en approche pas). La réserve compte `maxTokens` de
   * sortie : chez OpenAI le raisonnement est compté DANS ces jetons, et
   * `max_completion_tokens` le borne. xAI rend son coût exact, qui fait foi.
   * `recherche: 'perplexity'` : la recherche web passe par la Search API de
   * Perplexity (studio_recherche.js), allumee si PERPLEXITY_API_KEY est posee. */
  { id: 'gpt-6-astra', nom: 'GPT-6 Astra', api: 'gpt-6-astra', fournisseur: 'openai',
    entree: 10, sortie: 50, maxTokens: 8000, recherche: 'perplexity', effort: true,
    note: 'OpenAI\'s most capable, for the hardest work' },
  { id: 'gpt-6-sol', nom: 'GPT-6 Sol', api: 'gpt-6-sol', fournisseur: 'openai',
    entree: 2, sortie: 10, maxTokens: 8000, recherche: 'perplexity', effort: true,
    note: 'Strong all-rounder for coding and complex tasks' },
  { id: 'gpt-6-luna', nom: 'GPT-6 Luna', api: 'gpt-6-luna', fournisseur: 'openai',
    entree: 0.1, sortie: 0.5, maxTokens: 6000, recherche: 'perplexity', effort: true,
    note: 'Fastest and cheapest from OpenAI' },
  { id: 'grok-4-7', nom: 'Grok 4.7', api: 'grok-4.7', fournisseur: 'xai',
    entree: 2, sortie: 6, maxTokens: 8000, recherche: 'perplexity', effort: false,
    note: 'xAI\'s latest flagship' },
  { id: 'grok-4-20-reasoning', nom: 'Grok 4.20 Reasoning', api: 'grok-4.20-0309-reasoning', fournisseur: 'xai',
    entree: 1.25, sortie: 2.5, maxTokens: 8000, recherche: 'perplexity', effort: false,
    note: 'Thinks step by step before answering' },
  { id: 'grok-4-3', nom: 'Grok 4.3', api: 'grok-4.3', fournisseur: 'xai',
    entree: 1.25, sortie: 2.5, maxTokens: 6000, recherche: 'perplexity', effort: false,
    note: 'Fast and cheap from xAI' },
  /* ---- MODELES PEU CENSURES, ajoutes le 5 octobre 2026 (studio_compat.js) ----
   * Prix par million de jetons releves le meme jour dans la doc de chaque
   * fournisseur. Ils ne lisent PAS les pieces jointes (texte seul) : `vision:
   * false` les refuse a la page ET au serveur (voir repond). `effort: false` :
   * on n'envoie pas reasoning_effort (non garanti sur ces modeles).
   *   - Venice : « venice-uncensored-1-2 » (Dolphin Mistral 24B, Venice edition),
   *     0,20 $ / 0,90 $ (grille Venice).
   *   - OpenRouter : Dolphin Mistral 24B (Venice edition), 0,20 $ / 0,90 $. MAIS
   *     OpenRouter rend le cout EXACT dans `usage.cost` (usageDe) : la grille ici
   *     ne sert qu'a la reserve du pire cas, jamais a la facture.
   *   - DeepSeek : « flash » et « v4-pro ». DeepSeek a un tarif HEURE PLEINE /
   *     heure creuse ; on facture au tarif PLEIN (flash 0,30 $ / 1,20 $ ;
   *     v4-pro 1,32 $ / 3,96 $) pour ne JAMAIS facturer sous le cout reel.
   *   - Mistral : « mistral-large-latest », 0,50 $ / 1,50 $ (grille Mistral).
   * Peu censures cote app : AUCUN filtre de sortie ici (choix du proprietaire,
   * 05/10). Les fournisseurs amont gardent leur propre plancher legal. */
  { id: 'venice-uncensored', nom: 'Venice Uncensored', api: 'venice-uncensored-1-2', fournisseur: 'venice',
    entree: 0.2, sortie: 0.9, maxTokens: 4000, recherche: 'perplexity', effort: false, vision: false,
    note: 'Least filtered — Dolphin Mistral, Venice edition' },
  { id: 'dolphin-venice', nom: 'Dolphin (Venice Edition)', api: 'cognitivecomputations/dolphin-mistral-24b-venice-edition', fournisseur: 'openrouter',
    entree: 0.2, sortie: 0.9, maxTokens: 8000, recherche: 'perplexity', effort: false, vision: false,
    note: 'Uncensored, routed through OpenRouter' },
  { id: 'deepseek-flash', nom: 'DeepSeek Flash', api: 'deepseek-flash', fournisseur: 'deepseek',
    entree: 0.3, sortie: 1.2, maxTokens: 8000, recherche: 'perplexity', effort: false, vision: false,
    note: 'Fast and very cheap, lightly filtered' },
  { id: 'deepseek-v4-pro', nom: 'DeepSeek V4 Pro', api: 'deepseek-v4-pro', fournisseur: 'deepseek',
    entree: 1.32, sortie: 3.96, maxTokens: 8000, recherche: 'perplexity', effort: false, vision: false,
    note: 'DeepSeek\'s most capable' },
  { id: 'mistral-large', nom: 'Mistral Large', api: 'mistral-large-latest', fournisseur: 'mistral',
    entree: 0.5, sortie: 1.5, maxTokens: 8000, recherche: 'perplexity', effort: false, vision: false,
    note: 'Open-weights flagship, EU-based' },
];
/* ---- LES MODELES GRATUITS (18 octobre 2026, demande du proprietaire) ----
 * « Laisser le modele free ici » : des modeles ouverts servis SANS cle par
 * OVHcloud AI Endpoints (studio_compat.js, FOURNISSEURS.gratuit). Ils ne coutent
 * rien a la maison et ne facturent rien au joueur : ni cours, ni reserve. Ce qui
 * les borne, c'est la limite anonyme d'OVH (2 requetes/minute par IP et par
 * modele, IP du SERVEUR, donc partagee par tout le site) : chacun a des `repli`
 * (un 429 passe au suivant) et chaque joueur a GRATUIT_JOUR reponses par jour.
 * Ils restent HORS de MODELES : l'API des agents (agentic.js) et chat_x402 lisent
 * MODELES et ne doivent pas revendre ce qui est gratuit ici. Pas de recherche web
 * (Perplexity se paie), pas de photo (texte seul). Temps mesures le 18/10 pour une
 * phrase courte : Llama 3.3 70B 1,3 s, gpt-oss-120b 3,5 s, gpt-oss-20b 3,6 s. */
const GRATUITS = [
  { id: 'free-llama-3-3-70b', nom: 'Llama 3.3 70B', api: 'Meta-Llama-3_3-70B-Instruct', fournisseur: 'gratuit', gratuit: true,
    entree: 0, sortie: 0, maxTokens: 4000, recherche: null, effort: false, vision: false,
    repli: ['gpt-oss-120b', 'gpt-oss-20b'], note: 'Free — fast open model (prompts may be logged by the host)' },
  { id: 'free-gpt-oss-120b', nom: 'GPT-OSS 120B', api: 'gpt-oss-120b', fournisseur: 'gratuit', gratuit: true,
    entree: 0, sortie: 0, maxTokens: 4000, recherche: null, effort: false, vision: false,
    repli: ['Meta-Llama-3_3-70B-Instruct', 'gpt-oss-20b'], note: 'Free — OpenAI\'s open model, thinks first (prompts may be logged by the host)' },
  { id: 'free-gpt-oss-20b', nom: 'GPT-OSS 20B', api: 'gpt-oss-20b', fournisseur: 'gratuit', gratuit: true,
    entree: 0, sortie: 0, maxTokens: 3000, recherche: null, effort: false, vision: false,
    repli: ['Meta-Llama-3_3-70B-Instruct', 'gpt-oss-120b'], note: 'Free — small and quick (prompts may be logged by the host)' },
];
/* Reponses gratuites par joueur et par jour UTC (comptees a la reponse reussie). */
const GRATUIT_JOUR = () => Math.max(1, Number(process.env.STUDIO_GRATUIT_JOUR || 30));
const NOMS_FOURNISSEURS = { anthropic: 'Claude', openai: 'ChatGPT', xai: 'Grok',
  venice: 'Venice', openrouter: 'OpenRouter', deepseek: 'DeepSeek', mistral: 'Mistral', gratuit: 'Free' };
const DEFAUT = 'opus-5-5';
const EFFORTS = ['low', 'medium', 'high'];

/* ---- LES BORNES QUI RENDENT LE PIRE CAS CALCULABLE ----
 * Entrée : l'historique est coupé à ENTREE_MAX_CAR caractères (les plus
 * récents gardés). Pour la RÉSERVE on compte un jeton pour deux caractères
 * — bien plus que la réalité (~4 en anglais), donc la réserve couvre.
 * Recherche : au plus RECHERCHE_MAX appels, et RECHERCHE_JETONS de résultats
 * comptés en entrée dans le pire cas. Le coût réel, lui, vient de `usage`. */
const ENTREE_MAX_CAR = 24000;
const MESSAGE_MAX_CAR = 8000;
const SYSTEME_JETONS = 400;
const RECHERCHE_MAX = 3;
const RECHERCHE_JETONS = 30000;
const PRIX_RECHERCHE_USD = 0.01;          /* 10 $ les 1 000 recherches */
const MARGE = () => Math.max(1, Number(process.env.STUDIO_MARGE || 1.5));
const MIN_USD = 0.001;
const Rech = require('./studio_recherche');   /* la recherche web des modeles sans outil (Perplexity) */
const Jeton = require('./studio_jeton');       /* une adresse de jeton collee : marche, securite, colonie */
const Pieces = require('./studio_pieces');     /* une photo ou un PDF joint a la question */
const AlerteSolde = require('./alerte_solde'); /* credit epuise chez un fournisseur : alerte privee */

function modele(id) { return MODELES.find((m) => m.id === id) || null; }
/* Le chat de la page seul voit les gratuits (voir GRATUITS). */
function modeleChat(id) { return modele(id) || GRATUITS.find((m) => m.id === id) || null; }

/* Le quota gratuit : adresse (minuscules) -> { jour, n }. En memoire : un redeploiement le remet
   a zero, ce qui ne coute rien a la maison (le gratuit ne lui coute rien). */
const QUOTA_GRATUIT = new Map();
const jourUtc = (t) => new Date(t).toISOString().slice(0, 10);
function gratuitsRestants(addr, maintenant) {
  const q = QUOTA_GRATUIT.get(String(addr).toLowerCase());
  const pris = q && q.jour === jourUtc(maintenant || Date.now()) ? q.n : 0;
  return Math.max(0, GRATUIT_JOUR() - pris);
}
function prendGratuit(addr, maintenant) {
  const k = String(addr).toLowerCase(), j = jourUtc(maintenant || Date.now());
  const q = QUOTA_GRATUIT.get(k);
  QUOTA_GRATUIT.set(k, q && q.jour === j ? { jour: j, n: q.n + 1 } : { jour: j, n: 1 });
}

/** Le coût réel d'une réponse, en USD, lu dans `usage`. */
function coutUsd(m, usage) {
  const u = usage || {};
  /* La recherche Perplexity (0,005 $ la requete reussie) s'ajoute a tout. */
  const pplx = (Number(u.recherches_perplexity) || 0) * Rech.PRIX_USD;
  /* Le coût EXACT rendu par le fournisseur (xAI : cost_in_usd_ticks) fait foi. */
  if (Number.isFinite(u.coutExactUsd) && u.coutExactUsd > 0) return u.coutExactUsd + pplx;
  const entree = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) * 1.25
    + (u.cache_read_input_tokens || 0) * 0.1;
  const sortie = u.output_tokens || 0;
  const rech = (u.server_tool_use && u.server_tool_use.web_search_requests) || 0;
  return entree * m.entree / 1e6 + sortie * m.sortie / 1e6 + rech * PRIX_RECHERCHE_USD + pplx;
}

/** Le pire cas d'une requête, en USD, AVANT marge. `fiches` : les adresses
 *  de jeton lues pour la question, chacune ajoutant JETONS_PAR_FICHE en entrée. */
function pireCasUsd(m, messages, recherche, fiches, entreeComptee) {
  const car = (messages || []).reduce((s, x) => s + String(x.content || '').length, 0);
  /* Perplexity : une seule requete, et au plus JETONS_CONTEXTE de resultats
     ajoutes a la question. Claude : jusqu'a RECHERCHE_MAX recherches. */
  const pplx = recherche && m.recherche === 'perplexity';
  /* `entreeComptee` : le compte EXACT de l'entree (un PDF joint, compte par
     Anthropic avant l'appel) remplace l'estimation du texte et des images. */
  const base = Number.isFinite(entreeComptee) ? entreeComptee
    : Math.ceil(car / 2) + SYSTEME_JETONS + Pieces.jetonsImages(messages);
  const entree = base + (recherche ? (pplx ? Rech.JETONS_CONTEXTE : RECHERCHE_JETONS) : 0)
    + (Number(fiches) || 0) * Jeton.JETONS_PAR_FICHE;
  return entree * m.entree / 1e6 + m.maxTokens * m.sortie / 1e6
    + (recherche ? (pplx ? Rech.PRIX_USD : RECHERCHE_MAX * PRIX_RECHERCHE_USD) : 0);
}

/** Ce que le joueur paie pour un coût donné : marge, et un plancher. */
function factureUsd(cout) { return Math.max(MIN_USD, cout * MARGE()); }

/** Nettoie l'historique reçu : rôles connus, textes bornés, le plus récent
 *  gardé, commence et finit par l'utilisateur. Rend null s'il n'y a rien. */
function nettoie(messages) {
  const l = (Array.isArray(messages) ? messages : [])
    .filter((x) => x && (x.role === 'user' || x.role === 'assistant') && typeof x.content === 'string')
    .map((x) => {
      const pieces = x.role === 'user' && Array.isArray(x.pieces) && x.pieces.length ? x.pieces : null;
      /* Une photo seule, sans question : on la fait lire quand meme. */
      const content = x.content.trim().slice(0, MESSAGE_MAX_CAR) || (pieces ? 'See the attached file.' : '');
      return pieces ? { role: x.role, content, pieces } : { role: x.role, content };
    })
    .filter((x) => x.content);
  const garde = [];
  let total = 0;
  for (let i = l.length - 1; i >= 0; i--) {
    if (total + l[i].content.length > ENTREE_MAX_CAR) break;
    total += l[i].content.length;
    garde.unshift(l[i]);
  }
  while (garde.length && garde[0].role !== 'user') garde.shift();
  if (!garde.length || garde[garde.length - 1].role !== 'user') return null;
  return garde;
}

/* ---- LE COURS DU $SWOGE, CÔTÉ MAISON ----
 * Lu sur DexScreener (la même source que la colonie), piscine Robinhood la
 * plus profonde, gardé une minute. On retient le PLUS BAS du cours du moment
 * et de la médiane des 20 dernières lectures : un cours pompé une minute ne
 * fait pas payer moins. À défaut de lecture, le réglage `SWOGE_PRIX_USD`. */
const COURS = { t: 0, v: null, hist: [] };
const COURS_TTL_MS = 60000;
function mediane(a) { const s = a.slice().sort((x, y) => x - y); const k = s.length >> 1; return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2; }
function coursPrudent(dernier, hist) {
  const h = (hist || []).filter((x) => x > 0);
  if (!(dernier > 0)) return h.length ? mediane(h) : null;
  return h.length ? Math.min(dernier, mediane(h)) : dernier;
}
/* Le lecteur de la chaine, cree a la premiere lecture de secours (voir cours_chaine.js). */
let litChaine = null;
async function coursSwoge(prendre, maintenant, lit) {
  const t = maintenant || Date.now();
  if (COURS.v !== null && t - COURS.t < COURS_TTL_MS) return COURS.v;
  let lu = null;
  /* `STUDIO_DEX=0` coupe la lecture (essais, mode hors ligne) : on retombe
     sur le réglage `SWOGE_PRIX_USD`. */
  if (process.env.STUDIO_DEX !== '0') try {
    const f = prendre || fetch;
    const r = await f('https://api.dexscreener.com/latest/dex/tokens/' + config.SWOGE_TOKEN,
      { signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    const p = (j.pairs || []).filter((x) => String(x.chainId || '').toLowerCase() === 'robinhood')
      .sort((a, b) => ((b.liquidity && b.liquidity.usd) || 0) - ((a.liquidity && a.liquidity.usd) || 0));
    const v = p[0] ? Number(p[0].priceUsd) : NaN;
    if (v > 0) lu = v;
  } catch (e) { /* la lecture ratée retombe sur la chaîne, l'historique ou le réglage */ }
  /* ---- DEXSCREENER SE TAIT : LA PISCINE, SUR LA CHAÎNE (26 septembre 2026) ----
   * Voir cours_chaine.js : DexScreener rendait `pairs: null` pour le vrai
   * $SWOGE, et le chat se fermait faute de cours. La piscine connue, lue par
   * son adresse, donne le prix ; `coursPrudent` le borne comme l'autre. */
  if (lu === null && process.env.STUDIO_DEX !== '0') try {
    const CC = require('./cours_chaine');
    if (!lit && !litChaine) litChaine = CC.lecteurEthers(config.RPC_URL, config.CHAIN_ID);
    const v = await CC.cours({ lit: lit || litChaine, prendre, pool: process.env.SWOGE_POOL || CC.POOL, swoge: config.SWOGE_TOKEN });
    if (v > 0) { lu = v; COURS.source = 'chaine'; }
  } catch (e) { /* la chaîne muette aussi : l'historique ou le réglage */ }
  else if (lu !== null) COURS.source = 'dexscreener';
  if (lu !== null) { COURS.hist.push(lu); if (COURS.hist.length > 20) COURS.hist.shift(); }
  const v = coursPrudent(lu, COURS.hist) || studio.prixSwogeUsd();
  COURS.t = t; COURS.v = v || null;
  return COURS.v;
}

/* ---- JUSQU'A TROIS REPONSES EN VOL PAR JOUEUR ----
 * C'etait une : « une question a la fois ». Le 26 septembre 2026, SwoleMind
 * compare 2 ou 3 modeles sur la MEME question (demande du proprietaire) — trois
 * reponses partent ensemble, chacune reservee, facturee et rendue a part. La
 * borne passe donc a STUDIO_CHAT_EN_VOL (3) ; le rythme par minute, lui, compte
 * chaque reponse. */
const EN_VOL_MAX = () => Math.max(1, Number(process.env.STUDIO_CHAT_EN_VOL || 3));
const EN_VOL = {
  n: new Map(),
  has(a) { return (this.n.get(a) || 0) >= EN_VOL_MAX(); },
  add(a) { this.n.set(a, (this.n.get(a) || 0) + 1); },
  delete(a) { const k = (this.n.get(a) || 0) - 1; if (k > 0) this.n.set(a, k); else this.n.delete(a); },
  clear() { this.n.clear(); },
};
/* ---- ARRÊTER UNE RÉPONSE (demande du propriétaire, 26 septembre 2026) ----
 * « Je me suis trompé, je veux l'arrêter pour en faire une autre — pas grave de
 * ne pas récupérer ses jetons. » Sans arrêt, la réponse tenait sa place dans
 * EN_VOL jusqu'au bout (et fermer la page ne l'arrêtait pas : le serveur la
 * finit pour la reprise). La règle d'argent de l'arrêt :
 *   - avant que le fournisseur ne soit appelé : RIEN n'est facturé ;
 *   - après : la RÉSERVE est gardée (choix du propriétaire) — le fournisseur a
 *     pu déjà consommer, et un arrêt gratuit ferait lire une réponse partielle
 *     pour rien.
 * La place est libérée tout de suite ; le fournisseur reçoit le signal et
 * s'arrête aussi (moins de jetons payés par la maison).
 * Un arrêt peut arriver AVANT la requête elle-même (le clic précède le POST) :
 * il est retenu ARRET_AVANT_MS et la requête, à son arrivée, ne réserve rien. */
const ARRETS = new Map();          /* addr|rid → AbortController */
const ARRETES_AVANT = new Map();   /* addr|rid → horodatage de l'arrêt demandé */
const ARRET_AVANT_MS = 60000;
const cleArret = (addr, rid) => String(addr).toLowerCase() + '|' + String(rid || '');
/** Arrête les réponses d'une adresse (une seule si `rid`). Rend le nombre arrêté. */
function arrete(addr, rid, maintenant) {
  const t = maintenant || Date.now();
  for (const [k, v] of ARRETES_AVANT) if (t - v > ARRET_AVANT_MS) ARRETES_AVANT.delete(k);
  let n = 0;
  const pref = String(addr).toLowerCase() + '|';
  for (const [k, c] of ARRETS) if (rid ? k === cleArret(addr, rid) : k.startsWith(pref)) { c.abort(); n++; }
  if (rid && !n) ARRETES_AVANT.set(cleArret(addr, rid), t);
  return n;
}

const RYTHME = new Map();
const PAR_MINUTE = () => Math.max(1, Number(process.env.STUDIO_PAR_MINUTE || 8));
function rythmeOk(addr, maintenant) {
  const t = maintenant || Date.now();
  const l = (RYTHME.get(addr) || []).filter((x) => t - x < 60000);
  if (l.length >= PAR_MINUTE()) { RYTHME.set(addr, l); return false; }
  l.push(t); RYTHME.set(addr, l);
  return true;
}

/* ---- CE QU'ON MESURE (doctrine du dépôt : mesurer avant de changer) ----
 * Coût réel payé au fournisseur contre ce qu'on a facturé : la marge vécue,
 * et combien de fois la réserve a été dépassée (devrait rester à zéro). */
const MESURE = { requetes: 0, echecs: 0, coutUsd: 0, factureUsd: 0, depassements: 0, parModele: {},
  /* ask_agent payé d'avance en x402 (contrat §D.5, 27 septembre 2026) : le coût RÉEL de
     chaque exécution contre le prix fixe encaissé, les arrêts par le plafond, et ce qui a
     été servi sans être encaissé (agentic.js / x402.js). Le prix ne se baisse QUE sur ces
     mesures — même règle que les images (studio_media.js, prixFixeImageUsd). */
  horsSolde: { n: 0, coutUsd: 0, prixUsd: 0, arretsBudget: 0, nonRegles: 0, coutNonRegleUsd: 0 },
  /* Les gratuits (18/10) : servis, servis par un repli, echecs, dont refus de limite (429). C'est la
     mesure qui dira si la limite anonyme d'OVH tient le site, ou s'il faut OVH_AI_KEY. */
  gratuits: { n: 0, replis: 0, echecs: 0, limites: 0 } };
/* Les compteurs DURABLES (compteurs.js, 26 septembre 2026) : MESURE repart de
   zéro à chaque redéploiement. server.js pose `COMPTEUR.note` ; sans lui (essais), rien. */
const COMPTEUR = { note: null };
function compte(evenement, info) { if (COMPTEUR.note) { try { COMPTEUR.note(evenement, info); } catch (e) { /* jamais bloquant */ } } }
function mesure(id, cout, facture, depasse) {
  MESURE.requetes++; MESURE.coutUsd += cout; MESURE.factureUsd += facture;
  if (depasse) MESURE.depassements++;
  const p = MESURE.parModele[id] || (MESURE.parModele[id] = { n: 0, coutUsd: 0, factureUsd: 0 });
  p.n++; p.coutUsd += cout; p.factureUsd += facture;
}

/** Le catalogue montré à la page : prix indicatif « typique » et « max ». */
function catalogue(cours, cle) {
  /* `cle` : { anthropic, openai, xai } — ou un booleen (l'ancien appel : Claude seul). */
  const a = (cle && typeof cle === 'object') ? cle : { anthropic: !!cle, openai: false, xai: false };
  const actif = !!(a.anthropic || a.openai || a.xai);
  const gratuit = !!a.gratuit;
  const typique = (m) => 1500 * m.entree / 1e6 + 800 * m.sortie / 1e6;   /* une question courte */
  const enSwoge = (usd) => (cours > 0 ? Math.ceil(usd / cours) : null);
  return {
    /* Les gratuits ne lisent pas le cours : le chat reste ouvert pour eux seuls. */
    ouvert: (actif && cours > 0) || gratuit,
    gratuitJour: GRATUIT_JOUR(),
    note: !actif ? (gratuit ? 'Only the free models are on right now.' : 'The AI provider key is not set on the server yet.')
      : !(cours > 0) ? 'The $SWOGE price is unavailable right now — requests are paused so nobody is overcharged.' : null,
    monnaie: '$SWOGE', coursUsd: cours || null, marge: MARGE(), defaut: DEFAUT, efforts: EFFORTS,
    fournisseurs: Object.keys(NOMS_FOURNISSEURS).map((f) => ({ id: f, nom: NOMS_FOURNISSEURS[f], actif: !!a[f] })),
    modeles: MODELES.map((m) => ({
      id: m.id, nom: m.nom, note: m.note, fournisseur: m.fournisseur, nomFournisseur: NOMS_FOURNISSEURS[m.fournisseur],
      actif: !!a[m.fournisseur], effort: m.effort,
      /* Ce que le modele sait lire en piece jointe : les photos SAUF les modeles
         texte seul (vision === false), les PDF chez Claude seul. */
      pieces: { images: m.vision !== false, pdf: m.fournisseur === 'anthropic' },
      recherche: !!m.recherche && (m.recherche !== 'perplexity' || !!a.perplexity),
      typiqueSwoge: enSwoge(factureUsd(typique(m))),
      maxSwoge: enSwoge(factureUsd(pireCasUsd(m, [{ content: 'x'.repeat(4000) }], !!m.recherche))),
      /* Les memes montants en dollars, pour le credit (credits.js) : il ne depend pas du cours. */
      typiqueUsd: Math.ceil(factureUsd(typique(m)) * 1e4) / 1e4,
      maxUsd: Math.ceil(factureUsd(pireCasUsd(m, [{ content: 'x'.repeat(4000) }], !!m.recherche)) * 1e4) / 1e4,
    })).concat(GRATUITS.map((m) => ({
      id: m.id, nom: m.nom, note: m.note, fournisseur: m.fournisseur, nomFournisseur: NOMS_FOURNISSEURS[m.fournisseur],
      actif: gratuit, effort: false, gratuit: true, pieces: { images: false, pdf: false }, recherche: false,
      typiqueSwoge: 0, maxSwoge: 0, typiqueUsd: 0, maxUsd: 0,
    }))),
  };
}

/**
 * Une requête complète : réserve, appel, facture, rend.
 *   q    = { addr, modele, messages, recherche, effort }
 *   deps = { solde: { reserve(addr, wei) -> bool, regle(addr, reserveWei, factureWei) -> string },
 *            fournisseur: async ({ m, messages, recherche, effort, surTexte, surReflexion, surRecherche }) ->
 *                         { texte, sources, usage, stop, servi },
 *            cours: async () -> number|null,
 *            surTexte, surReflexion }
 * Rend { ok, ... } — jamais d'exception pour un refus attendu.
 */
async function repond(q, deps) {
  const addr = q && q.addr;
  if (!addr) return { ok: false, code: 401, raison: 'sign in with your wallet first' };
  /* BYOK (12/12) : une cle client ouvre un modele HORS catalogue. Le modele
     resolu arrive alors par les DEPS (serveur seul, jamais le fil) — `modeleChat`
     ne le connait pas, et c'est voulu : sans cette porte, le pilote s'arretait
     sur « unknown model » des la premiere etape. */
  const m0 = (deps && deps.modeleForce) || modeleChat(q.modele || DEFAUT);
  if (!m0) return { ok: false, code: 400, raison: 'unknown model' };
  /* Le gratuit ne se revend pas (x402) et ne pilote rien (agent, navigateur) : la page seule. */
  if (m0.gratuit && (deps.horsSolde || deps.pireCas)) return { ok: false, code: 400, raison: 'unknown model' };
  if (m0.gratuit && !gratuitsRestants(addr, q.maintenant)) {
    return { ok: false, code: 429, gratuitRestant: 0, raison: 'you have used your ' + GRATUIT_JOUR() + ' free answers for today — they come back at midnight UTC, or pick a paid model' };
  }
  /* `sortieMax` (le pilote du navigateur, 02/10) : une sortie plus courte que celle du modele.
     Le pire cas, donc la reserve, baisse d'autant ; les prix ne changent pas. Interne : la
     route du chat ne le transmet pas. */
  const m = q.sortieMax > 0 && q.sortieMax < m0.maxTokens ? Object.assign({}, m0, { maxTokens: Math.floor(q.sortieMax) }) : m0;
  if (deps.actif && !deps.actif(m.fournisseur)) return { ok: false, code: 503, raison: m.nom + ' is not switched on yet — pick another model.' };
  /* Les pieces jointes, verifiees AVANT tout : forme, taille, dimensions. */
  const vp = Pieces.verifie(q.messages);
  if (vp.erreur) return { ok: false, code: 400, raison: vp.erreur };
  const messages = nettoie(vp.messages);
  if (!messages) return { ok: false, code: 400, raison: 'empty question' };
  const pdf = Pieces.aUnPdf(messages);
  if (pdf && m.fournisseur !== 'anthropic') return { ok: false, code: 400, raison: 'PDFs are read by Claude models — pick Opus, Fable, Sonnet or Haiku.' };
  /* Les modeles texte seul (vision === false) refusent une photo jointe, comme
     les PDF chez les non-Claude : on le dit plutot que de laisser l'appel echouer. */
  if (m.vision === false && Pieces.aUneImage(messages)) return { ok: false, code: 400, raison: m.nom + ' can\'t read photos — pick another model, or remove the image.' };
  const recherche = !!q.recherche && !!m.recherche
    && (m.recherche !== 'perplexity' || !deps.actif || !!deps.actif('perplexity'));
  const effort = m.effort && EFFORTS.includes(q.effort) ? q.effort : null;
  const cle = cleArret(addr, q.rid || ('x' + Math.random()));
  if (q.rid && ARRETES_AVANT.has(cle)) { ARRETES_AVANT.delete(cle); return { ok: false, code: 409, arrete: true, raison: 'stopped before it started — nothing was charged' }; }
  if (EN_VOL.has(addr)) return { ok: false, code: 429, raison: 'too many answers at once — wait for one to finish' };
  /* `horsRythme` : le pilote a sa propre cadence et ses bornes (navigateur_pilote.js) — huit
     questions par minute arreteraient un jeu au milieu d'une main. Interne, comme sortieMax. */
  if (!q.horsRythme && !rythmeOk(addr, q.maintenant)) return { ok: false, code: 429, raison: 'too many questions — wait a minute' };

  const ctl = new AbortController();
  ARRETS.set(cle, ctl);
  try { return await repondSuite(q, deps, { addr, m, messages, pdf, recherche, effort, ctl }); }
  finally { ARRETS.delete(cle); }
}

async function repondSuite(q, deps, { addr, m, messages, pdf, recherche, effort, ctl }) {
  const arreteAvant = () => ({ ok: false, code: 409, arrete: true, raison: 'stopped — nothing was charged' });
  /* Un PDF : son cout depend de ses pages, qu'on ne sait pas compter ici. On
     demande le compte EXACT a Anthropic (gratuit) et on reserve sur lui. */
  let entreeComptee;
  if (pdf) {
    if (!deps.compte) return { ok: false, code: 503, raison: 'PDF reading is not switched on yet' };
    try { entreeComptee = await deps.compte({ m, messages }); }
    catch (e) { return { ok: false, code: 502, raison: 'could not read the PDF — you were not charged', detail: String(e && e.message || e).slice(0, 160) }; }
    if (!(entreeComptee > 0)) return { ok: false, code: 502, raison: 'could not read the PDF — you were not charged' };
    if (entreeComptee > Pieces.PDF_JETONS_MAX) return { ok: false, code: 413, raison: 'this PDF is too long for one question (~' + Math.round(entreeComptee / 1000) + 'k tokens, max ' + Pieces.PDF_JETONS_MAX / 1000 + 'k) — send fewer pages' };
  }

  /* `deps.horsSolde` : payé AILLEURS (x402, d'avance, ask_agent) — ni cours, ni réserve,
     ni règlement sur un solde de jeu ; le coût réel est quand même lu et compté. */
  const hors = !!deps.horsSolde;
  if (m.gratuit) return repondGratuit(q, deps, { addr, m, messages, ctl, arreteAvant });
  const cours = hors ? null : await deps.cours();
  if (!hors && !(cours > 0)) return { ok: false, code: 503, raison: 'the $SWOGE price is unavailable — try again shortly' };
  if (ctl.signal.aborted) return arreteAvant();
  const dec = config.DECIMALS || 18;
  /* Une adresse de jeton dans la question : sa fiche (marche, securite,
     colonie) rejoint la question, et la reserve compte ses jetons. */
  const adresses = deps.jetons ? Jeton.adressesDe(messages[messages.length - 1].content) : [];
  /* `deps.pireCas` : un fournisseur qui enchaine plusieurs appels (l'agent de
     SwogeAgentic) donne SON pire cas ; la regle de la reserve ne change pas. */
  const reserveUsd = factureUsd(deps.pireCas ? deps.pireCas(m, messages, recherche)
    : pireCasUsd(m, messages, recherche, adresses.length, entreeComptee));
  const reserveWei = hors ? 0n : studio.montantBaseDe(reserveUsd, cours, dec);
  const solde0 = hors ? { reserve: () => true, regle: () => null } : deps.solde;
  if (!solde0.reserve(addr, reserveWei)) {
    return { ok: false, code: 402, raison: 'balance too low for this model',
      requisSwoge: studio.formateBase(reserveWei, dec) };
  }

  EN_VOL.add(addr);
  let r, fiches = [], appele = false;
  /* L'arrêt gagne la course : la place se libère sans attendre le fournisseur. */
  const arret = new Promise((res, rej) => {
    const f = () => rej(Object.assign(new Error('stopped'), { arrete: true }));
    if (ctl.signal.aborted) f(); else ctl.signal.addEventListener('abort', f, { once: true });
  });
  arret.catch(() => {});
  try {
    const travail = (async () => {
      let envoyes = messages;
      if (adresses.length) {
        if (deps.surJeton) deps.surJeton();
        try { fiches = await deps.jetons(adresses); } catch (e) { fiches = []; }
        if (fiches.length) {
          const der = messages[messages.length - 1];
          envoyes = messages.slice(0, -1).concat([Object.assign({}, der, { content: der.content + '\n\n---\n' + Jeton.contexte(fiches) })]);
        }
      }
      if (ctl.signal.aborted) throw Object.assign(new Error('stopped'), { arrete: true });
      appele = true;
      return deps.fournisseur({ m, messages: envoyes, recherche, effort, signal: ctl.signal,
        surTexte: (t) => { if (!ctl.signal.aborted && deps.surTexte) deps.surTexte(t); },
        surReflexion: deps.surReflexion || (() => {}),
        surRecherche: deps.surRecherche || (() => {}),
        surOutil: deps.surOutil, surResultat: deps.surResultat, surEtape: deps.surEtape });
    })();
    travail.catch(() => {});      /* perdante de la course : son rejet ne doit pas remonter seul */
    r = await Promise.race([travail, arret]);
  } catch (e) {
    if (ctl.signal.aborted) {
      EN_VOL.delete(addr);
      MESURE.arretes = (MESURE.arretes || 0) + 1;
      if (!appele) { solde0.regle(addr, reserveWei, 0n); return arreteAvant(); }
      if (hors) return { ok: false, code: 409, arrete: true, raison: 'stopped', coutUsd: null };
      /* Le fournisseur avait commencé : la réserve est gardée (règle du propriétaire). */
      const solde = deps.solde.regle(addr, reserveWei, reserveWei);
      /* Facturé (la réserve gardée), coût réel inconnu : l'appel a été coupé. */
      compte('chat_facture', { outil: 'chat:' + m.id, canal: q.canal || (deps.pireCas ? 'agent' : 'chat'), qui: addr, usd: Number(reserveUsd.toFixed(5)), coutUsd: null, sorte: 'arrete' });
      return { ok: false, code: 409, arrete: true, raison: 'stopped — the amount reserved for this answer is kept',
        factureSwoge: studio.formateBase(reserveWei, dec), factureUsd: Number(reserveUsd.toFixed(5)), solde };
    }
    /* Échec avant toute réponse facturable : on rend TOUT. */
    solde0.regle(addr, reserveWei, 0n);
    MESURE.echecs++;
    /* Un crédit épuisé ou une clé refusée chez le fournisseur : le propriétaire
       est prévenu en privé (alerte_solde, 09/10/2026) — le joueur, lui, n'a vu
       que « the AI provider failed ». */
    AlerteSolde.erreur(m.fournisseur, e);
    EN_VOL.delete(addr);
    /* Hors solde (x402) : ce que l'execution a deja coute avant la panne (studio_agent le
       joint a l'erreur) remonte, pour le registre des pertes (contrat §D.6). */
    return { ok: false, code: 502, raison: 'the AI provider failed — you were not charged', detail: String(e && e.message || e).slice(0, 160),
      coutUsd: hors ? (Number(e && e.coutUsd) || null) : null };
  }
  EN_VOL.delete(addr);
  AlerteSolde.succes(m.fournisseur);   /* le fournisseur a repondu : une nouvelle panne se redira vite */
  if (hors) {
    /* Payé d'avance : le coût RÉEL (appels finis + recherches + pire cas d'un appel coupé
       par le délai) contre le prix encaissé. `chat_facture` note le PRIX x402 (ou 0) en
       `usd` : jamais le coût majoré — sinon l'exécution compterait deux fois, en
       chat_facture ET en paye_x402. */
    const cout = coutUsd(m, r.usage) + (Number(r.coutSupplementUsd) || 0);
    const H = MESURE.horsSolde;
    H.n++; H.coutUsd += cout; H.prixUsd += Number(deps.prixUsd) || 0; if (r.arretBudget) H.arretsBudget++;
    MESURE.requetes++; MESURE.coutUsd += cout;
    compte('chat_facture', { outil: 'chat:' + m.id, canal: q.canal || 'rest', qui: addr, usd: Number(deps.prixUsd) || 0, coutUsd: cout, sorte: 'x402' });
    return { ok: true, texte: r.texte || '', sources: Jeton.sources(fiches).concat(r.sources || []), stop: r.stop || null,
      jetons: fiches.map(Jeton.carte).concat(r.jetons || []), etapes: r.etapes || undefined, modele: m.id, servi: r.servi || m.api,
      coutUsd: Number(cout.toFixed(6)), arretBudget: !!r.arretBudget, arretDelai: !!r.arretDelai };
  }

  /* Le repli (Fable 5.1 → Opus 4.8) facture aux tarifs du modèle demandé,
     qui sont les plus hauts : la maison ne perd pas, le joueur le sait. */
  const cout = coutUsd(m, r.usage);
  const facture = factureUsd(cout);
  let factureWei = studio.montantBaseDe(facture, cours, dec);
  const depasse = factureWei > reserveWei;
  if (depasse) {
    console.error('[chat] DÉPASSEMENT de réserve ' + m.id + ' : ' + facture.toFixed(4) + ' $ > réserve ' + reserveUsd.toFixed(4) + ' $');
    factureWei = reserveWei;
  }
  const solde = deps.solde.regle(addr, reserveWei, factureWei);
  mesure(m.id, cout, facture, depasse);
  /* Le canal : celui que l'appelant donne (rest | mcp pour ask_agent), sinon
     l'agent (plusieurs appels : deps.pireCas) ou le chat. Facturé = ce qui a été débité. */
  compte('chat_facture', { outil: 'chat:' + m.id, canal: q.canal || (deps.pireCas ? 'agent' : 'chat'), qui: addr,
    usd: depasse ? Number(reserveUsd.toFixed(5)) : Number(facture.toFixed(5)), coutUsd: cout });
  return {
    ok: true, texte: r.texte || '', sources: Jeton.sources(fiches).concat(r.sources || []), stop: r.stop || null,
    jetons: fiches.map(Jeton.carte).concat(r.jetons || []),
    etapes: r.etapes || undefined,
    modele: m.id, servi: r.servi || m.api, recherche,
    factureSwoge: studio.formateBase(factureWei, dec), factureUsd: Number(facture.toFixed(5)),
    usage: { entree: (r.usage && r.usage.input_tokens) || 0, sortie: (r.usage && r.usage.output_tokens) || 0,
      recherches: ((r.usage && r.usage.server_tool_use && r.usage.server_tool_use.web_search_requests) || 0)
        + ((r.usage && r.usage.recherches_perplexity) || 0) },
    solde,
  };
}

/* Une reponse gratuite : ni cours, ni reserve, ni facture. Le meme fournisseur (studio_compat),
   les memes arrets ; le quota se prend a la reponse REUSSIE (une panne d'OVH ne le mange pas). */
async function repondGratuit(q, deps, { addr, m, messages, ctl, arreteAvant }) {
  if (ctl.signal.aborted) return arreteAvant();
  EN_VOL.add(addr);
  let r;
  try {
    r = await deps.fournisseur({ m, messages, recherche: false, effort: null, signal: ctl.signal,
      surTexte: (t) => { if (!ctl.signal.aborted && deps.surTexte) deps.surTexte(t); },
      surReflexion: deps.surReflexion || (() => {}), surRecherche: () => {} });
  } catch (e) {
    EN_VOL.delete(addr);
    if (ctl.signal.aborted) return arreteAvant();
    MESURE.gratuits.echecs++;
    const limite = e && e.statut === 429;
    if (limite) MESURE.gratuits.limites++;
    return { ok: false, code: limite ? 429 : 502, gratuit: true,
      raison: limite ? 'the free models are busy right now — try again in a minute, or pick a paid model' : 'the free model failed — try again, or pick a paid model',
      detail: String(e && e.message || e).slice(0, 160) };
  }
  EN_VOL.delete(addr);
  if (ctl.signal.aborted) return arreteAvant();
  prendGratuit(addr, q.maintenant);
  MESURE.gratuits.n++;
  if (r.servi && r.servi !== m.api) MESURE.gratuits.replis++;
  compte('chat_gratuit', { outil: 'chat:' + m.id, canal: 'chat', qui: addr, usd: 0, coutUsd: 0, sorte: r.servi || m.api });
  return { ok: true, gratuit: true, texte: r.texte || '', sources: [], stop: r.stop || null, jetons: [],
    modele: m.id, servi: r.servi || m.api, recherche: false, factureSwoge: '0', factureUsd: 0,
    gratuitRestant: gratuitsRestants(addr, q.maintenant),
    usage: { entree: (r.usage && r.usage.input_tokens) || 0, sortie: (r.usage && r.usage.output_tokens) || 0, recherches: 0 } };
}

module.exports = {
  GRATUITS, GRATUIT_JOUR, QUOTA_GRATUIT, modeleChat, gratuitsRestants,
  MODELES, DEFAUT, EFFORTS, modele, coutUsd, pireCasUsd, factureUsd, nettoie,
  coursPrudent, coursSwoge, catalogue, repond, arrete, ARRETS, MESURE, COMPTEUR, EN_VOL, RYTHME, COURS,
  ENTREE_MAX_CAR, RECHERCHE_MAX, PRIX_RECHERCHE_USD, SYSTEME_JETONS,
};
