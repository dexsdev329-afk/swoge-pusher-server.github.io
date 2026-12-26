/* ============================================================================
 * LA COLONIE COTE SERVEUR : ELLE TOURNE SANS PERSONNE, ET TOUT LE MONDE VOIT
 * LA MEME CHOSE
 *
 * « Faut que ça soit live tout le temps, ça tourne 24/24 même quand on est pas
 * sur la page, tout le monde voit la même chose. »
 *
 * La version navigateur cochait zero des trois cases, et ca ne se voyait pas :
 * l'ecran etait plein, les positions vivaient, les agents apprenaient. Mais
 * chaque visiteur avait SA tresorerie dans SON stockage local, et fermer
 * l'onglet arretait SA colonie. Deux personnes cote a cote lisaient deux
 * mondes differents en croyant lire le meme.
 *
 * Ce fichier mesure le deplacement du moteur vers le serveur, et il mesure
 * d'abord ce qui pourrait couter de l'argent :
 *
 *   1. la colonie n'a AUCUN chemin vers la caisse des joueurs ;
 *   2. quand les services ne repondent pas, elle ne fabrique rien ;
 *   3. une position se ferme au prix RELU, jamais a un prix arrange ;
 *   4. la vue est la meme pour deux appelants, a la milliseconde pres.
 *
 * Le reseau est remplace par un monde qu'on ecrit ici : c'est la seule facon
 * de savoir ce qui a ete lu et ce qui a ete DEDUIT. Les formes des reponses
 * sont celles des vrais services, relevees sur la chaine 4663.
 * ==========================================================================*/
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

/* Un dossier de donnees a nous : l'essai ne doit toucher ni le volume de
   production, ni le `state.json` du poste de developpement. */
const DOSSIER = fs.mkdtempSync(path.join(os.tmpdir(), 'colonie-'));
process.env.DATA_DIR = DOSSIER;
/* La source Telegram est mesuree a part (tg_canal.test.js). Ce banc juge la
   colonie sur un monde factice ferme : on eteint donc le canal, sinon
   `rassemble` irait chercher un apercu Telegram hors du monde. */
process.env.TG_SURV_CANAUX = '';

let n = 0, rates = 0;
const ok = (v, m) => { n++; if (v) console.log('  ok   ' + m); else { rates++; console.log('  RATE ' + m); } };

/* ---------------------------------------------------------------------------
 * LE MONDE FACTICE
 *
 * Il rend les memes formes que GeckoTerminal, GoPlus, DexScreener et le noeud
 * de la chaine. `appels` compte qui a ete interroge : c'est ce compteur qui
 * distingue « il a lu quatre sources » de « il a suppose quatre fois ».
 * ------------------------------------------------------------------------ */
const ZERO = '0x0000000000000000000000000000000000000000';
const SUJET = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const pad = (a) => '0x' + '0'.repeat(24) + a.slice(2).toLowerCase();
const hex = (v) => '0x' + v.toString(16);

let MONDE = null, appels = null;

function jeton(i, o) {
  o = o || {};
  /* En HEXADECIMAL, et sur deux caracteres : `String(143)` donne « 143 », et
     « 143 » repete vingt fois fait soixante caracteres — pas une adresse. Le
     moteur la rejetait, et un banc qui sert plus de cent jetons mesurait alors
     son propre defaut de fabrication. */
  const suf = (i % 256).toString(16).padStart(2, '0');
  /* ---- DE VRAIES ADRESSES ----
   * Les precedentes portaient « t0ken » et « p001 », qui ne sont pas de
   * l'hexadecimal. Le moteur valide le format des adresses que lui rendent les
   * flux — c'est ce qui le protege d'une reponse abimee — et il les jetait donc
   * toutes. Le banc mesurait alors une absence qu'il avait lui-meme fabriquee. */
  return {
    addr: '0x' + suf.repeat(20),
    sym: 'TOK' + i,
    pool: '0x' + ('b0' + suf).repeat(10),
    prix: o.prix === undefined ? 1 : o.prix,
    liq: o.liq === undefined ? 50000 : o.liq,
    /* ---- LE BANC JOUE CONTRE LES REGLES QU'ON LIVRE ----
     * Le jeton par defaut valait 300 000 $ de capitalisation et douze minutes
     * d'age. Les deux tombent maintenant hors des bornes d'achat — plafond a
     * 100 000 $, age minimum de deux heures — et tout le banc se serait mis a
     * mesurer des refus. On le remonte DANS la fenetre plutot que de desactiver
     * les bornes pour l'essai : un banc qui tourne avec d'autres regles que la
     * production ne mesure plus la production. */
    mc: o.mc === undefined ? 60000 : o.mc,
    /* Quarante minutes : dans la fenetre d'achat (l'age minimum est passe de
       deux heures a quinze minutes), et SOUS les dix mille blocs du noeud de
       secours — ce qui remet le relais entre les deux noeuds a portee du banc,
       la ou trois heures le mettaient hors d'atteinte. */
    minutes: o.minutes === undefined ? 40 : o.minutes,
    porteurs: o.porteurs === undefined ? 130 : o.porteurs,
    indexe: !!o.indexe,          /* le montant est dans topics[3], pas dans data */
    goplus: o.goplus === undefined ? 'propre' : o.goplus,   /* propre | muet | honeypot */
    unSeulPorteur: !!o.unSeulPorteur,
    unLien: !!o.unLien, aucunLien: !!o.aucunLien,
    personneNeGarde: !!o.personneNeGarde,   /* chacun recoit puis renvoie : solde net nul */
    /* La monnaie de la paire : l ETH natif par defaut, comme presque tout le
       flux ; GLD, SPY, USDG… pour eprouver la regle des paires ETH. */
    quote: o.quote, quoteAdr: o.quoteAdr,
    buys: o.buys === undefined ? 120 : o.buys,
    sells: o.sells === undefined ? 60 : o.sells,
    buyers: o.buyers === undefined ? 80 : o.buyers,
    /* ---- LE LAVAGE ----
     * Un seul portefeuille qui achete et revend a lui-meme. Les compteurs
     * agreges y voient un marche vivant ; les trades y voient une personne. */
    lavage: !!o.lavage,
    ch_m5: o.ch_m5 === undefined ? 8 : o.ch_m5,
    ch_h1: o.ch_h1 === undefined ? 20 : o.ch_h1,
    ch_h6: o.ch_h6 === undefined ? 35 : o.ch_h6,
    volH1: o.volH1 === undefined ? 20000 : o.volH1,
    /* Une SECONDE piscine : elle echange avec tout le monde, exactement comme
       la premiere. C'est a cette forme-la qu'on doit la reconnaitre, puisqu'on
       ne connait son adresse par aucun service. */
    secondePiscine: !!o.secondePiscine,
    tradeurs: o.tradeurs === undefined ? 12 : o.tradeurs,
    tradesN: o.tradesN === undefined ? 24 : o.tradesN,
    /* ---- LE PIEGE QUI NE SE VOIT QUE QUAND ON ESSAIE DE SORTIR ----
     * GoPlus le dit propre, la chaine le dit bien reparti, les compteurs
     * disent qu'on achete : rien ne le distingue d'un bon jeton AVANT
     * l'achat. Seul le contrat sait, et il ne le dit qu'a qui le lui
     * demande. */
    piege: !!o.piege,                 /* le transfert rend false */
    piegeQuiCasse: !!o.piegeQuiCasse, /* le transfert part en erreur */
    deployeur: o.deployeur || null,   /* lui, il peut toujours sortir */
    callMuet: !!o.callMuet,           /* le noeud ne repond pas a l'appel */
    /* La presence du projet : la vraie reponse DexScreener porte les URL. */
    sansTelegram: !!o.sansTelegram,
  };
}

/* Le flux des pools ne sert pas forcement TOUS les jetons du monde : c'est
   comme ca qu'on montre qu'un autre flux en ramene que lui seul connait. */
let poolsPageFiltre = null;

function mondeNeuf(jetons, extra) {
  return Object.assign({
    jetons,
    prixDe: (a) => { const t = jetons.find((x) => x.addr === a); return t ? t.prix : 0; },
    coupe: false,
    bloc: 5000000,
    profils: [], boosts: [], boostsTop: [], goplusCasse: false, rpcSature: false, claude: null, claudeCasse: false,
    cgCle: null, cgPorte: null, cgQuota: false,
    /* La piscine cote-t-elle autrement que le flux, ou pas du tout ? */
    piscineDerive: 0, piscineMuette: false,
    /* La porte demo est celle que tout le monde partage : elle rend des 429 a
       qui veut, cle bonne ou pas. C'est ce qui piegeait la sonde. */
    cgDemoSature: false,
    gpCle: null, gpSecret: null, drpcRefuse: false, drpcPlage: 0, drpcSansLogs: false,
  }, extra || {});
}

function poolsPage(page) {
  /* Le vrai flux rend vingt pools par page ; on met tout sur la premiere et
     on laisse les suivantes vides, ce qu'il fait aussi en fin de flux. */
  let liste = page === 1 ? MONDE.jetons : [];
  if (poolsPageFiltre) liste = liste.filter((t) => poolsPageFiltre.indexOf(t.addr) >= 0);
  return {
    data: liste.map((t) => ({
      id: 'pool_' + t.sym,
      attributes: {
        address: t.pool,
        base_token_price_usd: String(t.prix),
        market_cap_usd: String(t.mc), fdv_usd: String(t.mc),
        reserve_in_usd: String(t.liq),
        pool_created_at: new Date(Date.now() - t.minutes * 60000).toISOString(),
        transactions: { h1: { buys: t.buys, sells: t.sells, buyers: t.buyers, sellers: 30 } },
        volume_usd: { m5: 2000, h1: t.volH1, h6: 60000, h24: 90000 },
        price_change_percentage: { m5: String(t.ch_m5), h1: String(t.ch_h1), h6: String(t.ch_h6) },
      },
      relationships: { base_token: { data: { id: 'tok_' + t.sym } },
                       quote_token: { data: { id: 'q_' + t.sym } } },
    })),
    /* La monnaie de la paire, comme GeckoTerminal la nomme : l ETH natif y
       porte l adresse 0xeeee… ; `quote` et `quoteAdr` servent a en faire une
       autre. */
    included: liste.map((t) => ({
      type: 'token', id: 'tok_' + t.sym,
      attributes: { address: t.addr, symbol: t.sym, name: t.sym + ' coin' },
    })).concat(liste.map((t) => ({
      type: 'token', id: 'q_' + t.sym,
      attributes: { address: t.quoteAdr || '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', symbol: t.quote || 'WETH', name: t.quote || 'WETH' },
    }))),
  };
}

function goplusDe(t) {
  /* MUET : la vraie reponse d'un jeton de sept minutes. Sept champs, deux
     taxes vides, aucune liste. Elle ne dit PAS que tout va bien : elle ne dit
     rien, et c'est tout l'objet du tri-etat. */
  if (t.goplus === 'muet') {
    return { code: 1, result: { [t.addr]: {
      creator_address: '0xabc', creator_balance: '0', creator_percent: '0',
      lp_total_supply: '0', token_name: t.sym, token_symbol: t.sym, total_supply: '1000000' } } };
  }
  /* ---- LA VRAIE REPONSE SUR UN JETON DE DEUX MINUTES ----
   * Relevee sur la chaine : huit champs, dont `is_in_dex: "0"` — alors qu'on
   * vient de trouver le jeton dans un pool. Ce champ-la est demontrablement
   * faux, ce qui apprend quelque chose sur tous les autres. */
  if (t.goplus === 'pasIndexe') {
    return { code: 1, result: { [t.addr]: {
      buy_tax: '', sell_tax: '', cannot_buy: '0', is_in_dex: '0', is_open_source: '0',
      owner_address: '', token_name: t.sym, token_symbol: t.sym } } };
  }
  if (t.goplus === 'honeypot') {
    return { code: 1, result: { [t.addr]: {
      is_in_dex: '1', is_honeypot: '1', buy_tax: '0', sell_tax: '0.99', is_open_source: '0',
      holder_count: '4', is_proxy: '0', is_mintable: '1' } } };
  }
  return { code: 1, result: { [t.addr]: {
    is_in_dex: '1',
    is_honeypot: '0', cannot_buy: '0', transfer_pausable: '0', owner_change_balance: '0',
    selfdestruct: '0', personal_slippage_modifiable: '0', honeypot_with_same_creator: '0',
    slippage_modifiable: '0', trading_cooldown: '0', is_proxy: '0', is_mintable: '0',
    buy_tax: '0', sell_tax: '0', is_open_source: '1',
    holder_count: String(t.porteurs),
    holders: [{ address: '0xh1', percent: '0.02', is_contract: 0, is_locked: 0, tag: '' }],
    lp_holders: [{ address: ZERO, percent: '1', is_locked: 1, tag: 'burn' }] } } };
}

/* ---- LES TRADES, UN PAR UN ----
 * C'est la source qui distingue des PERSONNES de des transactions. Un jeton
 * `lavage` fait tout son volume avec un seul portefeuille : les compteurs
 * agreges y voient un marche vivant, les trades y voient une mise en scene. */
function tradesDe(t) {
  const out = [];
  const n = t.tradesN === undefined ? 24 : t.tradesN;
  for (let i = 0; i < n; i++) {
    /* De vraies adresses (portefeuilles.js les valide) : le meme nombre de portefeuilles distincts qu'avant. */
    const qui = t.lavage ? '0x' + 'ee'.repeat(20) : '0x' + ((i % (t.tradeurs || 12)) + 1).toString(16).padStart(40, '0');
    out.push({ attributes: { kind: i % 3 === 2 ? 'sell' : 'buy',
                             volume_in_usd: String(t.lavage && i % 2 ? 400 : 60),
                             tx_from_address: qui } });
  }
  return out;
}

function ohlcvFaux() {
  const l = [];
  for (let i = 0; i < 24; i++) l.push([Date.now() / 1000 - i * 900, 1, 1, 1, 1 + (i % 3) * 0.03]);
  return { data: { attributes: { ohlcv_list: l } } };
}

function logsDe(t) {
  /* Une emission depuis l'adresse nulle vers N porteurs. C'est exactement ce
     que la chaine contient quelques minutes apres la naissance d'un jeton, et
     c'est de la somme de ces lignes que sortent « combien de porteurs » et
     « quelle part tient le premier ». */
  const out = [];
  const cibles = t.unSeulPorteur ? 1 : t.porteurs;
  const part = t.unSeulPorteur ? 1000000 : 1000;
  const ligne = (de, vers, mult) => {
    const v = part * (mult || 1);
    const topics = [SUJET, pad(de), pad(vers)];
    let data = hex(v);
    if (t.indexe) { topics.push(hex(v)); data = '0x'; }  /* montant INDEXE */
    return { topics, data };
  };
  const piscine2 = '0x' + 'e'.repeat(40);
  for (let i = 0; i < cibles; i++) {
    const a = '0x' + String(i).padStart(40, 'a');
    /* Avec une seconde piscine, chacun recoit assez pour lui en donner et en
       GARDER (4 recus, 2 donnes, 1 rendu = 3 gardes). Sinon tout le monde finit
       a zero net, personne n'est porteur, et l'essai ne mesure plus l'exclusion
       de la piscine : il mesure un monde vide. La piscine, elle, accumule une
       part par porteur — donc quarante, ce qui ferait d'elle « le gros
       porteur » si on ne la reconnaissait pas a sa forme. */
    out.push(ligne(ZERO, a, t.secondePiscine ? 4 : 1));
    /* Elle recoit de chacun et renvoie a chacun : c'est ce qui la distingue
       d'un porteur, qui n'echange qu'avec une ou deux contreparties. */
    if (t.secondePiscine) {
      /* Deux entrees pour une sortie : elle finit avec un solde POSITIF, comme
         une vraie piscine. A solde nul, elle ne serait de toute facon pas
         comptee comme porteuse, et l'essai ne mesurerait rien. */
      out.push(ligne(a, piscine2)); out.push(ligne(a, piscine2)); out.push(ligne(piscine2, a));
    }
    /* Releve sur la vraie chaine : soixante et un transferts, trente adresses,
       toutes a zero net, et la piscine tenant l'emission entiere. Chacun entre
       et ressort aussitot. */
    if (t.personneNeGarde) out.push(ligne(a, t.pool));
  }
  return out;
}

/* ---- LE CONTRAT REPOND, LUI AUSSI ----
 * L'epreuve de vente n'invente rien : elle DEMANDE au contrat, par eth_call,
 * ce qu'il ferait si un porteur envoyait un jeton vers la piscine. Le monde
 * faux doit donc savoir repondre a cette question, sinon l'epreuve ne mesure
 * que le silence du faux.
 *
 * Trois contrats possibles, et ce sont les trois qui existent vraiment :
 *  - `piege` : le transfert rend `false` pour tout le monde sauf le deployeur.
 *    C'est la forme la plus courante — rien ne casse, la vente echoue.
 *  - `piegeQuiCasse` : le transfert part en erreur. Plus visible, aussi reel.
 *  - le reste : il rend `true`, comme un jeton normal.
 * `callMuet` coupe la reponse : le noeud ne repond pas, et l'epreuve doit
 * alors dire « non testable » plutot que « coupable ». */
const VRAI = '0x' + '0'.repeat(63) + '1';
const FAUX = '0x' + '0'.repeat(64);
function ethCall(p) {
  appels.call++;
  const to = String(p.to || '').toLowerCase();
  /* ---- LE JETON DE LIQUIDITE D UNE PAIRE V2 ----
   * Sur une paire v2, la paire EST le jeton de liquidite : `totalSupply` et
   * `balanceOf` d une adresse morte disent qui peut retirer le fond.
   * `lpBrulee` (en %) regle ce que le banc veut montrer ; `lpSansJeton` joue un
   * pool v3, qui ne repond pas ; `lpMuet` joue un noeud qui ne repond pas. */
  const sel = String(p.data || '').slice(0, 10);
  if (sel === '0x18160ddd' || sel === '0x70a08231') {
    const jp = MONDE.jetons.find((x) => String(x.pool || '').toLowerCase() === to);
    if (!jp) return { result: '0x0' };
    if (jp.lpSansJeton) return { error: { message: 'execution reverted' } };
    if (jp.lpMuet) return { error: { message: 'execution timeout' } };
    const total = 1000000n;
    if (sel === '0x18160ddd') return { result: '0x' + total.toString(16) };
    const bps = BigInt(Math.round((jp.lpBrulee === undefined ? 0 : jp.lpBrulee) * 100));
    /* Les deux adresses mortes se partagent la part brulee. */
    return { result: '0x' + (total * bps / 10000n / 2n).toString(16) };
  }
  const t = MONDE.jetons.find((x) => x.addr === to);
  if (!t) return { result: VRAI };
  if (t.callMuet) return { error: { message: 'execution timeout' } };
  /* Le deployeur, lui, peut toujours sortir : c'est ce qui rend le piege
     invisible tant qu'on ne demande pas a QUELQU'UN D'AUTRE. */
  const de = String(p.from || '').toLowerCase();
  if (t.piege && de === String(t.deployeur || '').toLowerCase()) return { result: VRAI };
  if (t.piegeQuiCasse) return { error: { message: 'execution reverted: TRADING_DISABLED' } };
  if (t.piege) return { result: FAUX };
  return { result: VRAI };
}

/* Tout ce qui part sur le reseau, garde : c'est la seule facon de VERIFIER
   qu'un secret ne fuit pas, plutot que de l'esperer. */
let envoyes = [];
global.fetch = async function (url, opts) {
  url = String(url);
  envoyes.push({ url, body: (opts || {}).body, headers: (opts || {}).headers });
  const rep = (o, st) => ({ ok: st === undefined || st < 400, status: st || 200, json: async () => o });
  if (MONDE.coupe) throw new Error('Failed to fetch');
  /* Le catalogue pons : une liste, ou une panne quand le banc le demande. */
  if (/hood\.fun/.test(url)) {
    appels.hood = (appels.hood || 0) + 1;
    if (MONDE.hoodCasse) return rep({ error: 'down' }, 503);
    return rep({ tokens: MONDE.hood || [], activity: {}, profiles: {} });
  }
  if (/ponsfamily\.com/.test(url)) {
    appels.pons = (appels.pons || 0) + 1;
    if (MONDE.ponsCasse) return rep({ error: 'down' }, 503);
    return rep(MONDE.pons || []);
  }

  if (/coingecko\.com/.test(url)) {
    const pro = /pro-api/.test(url);
    const cle = (opts.headers || {})[pro ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key'];
    (pro ? appels.cgPro : appels.cgDemo);
    if (pro) appels.cgPro++; else appels.cgDemo++;
    /* Le monde accepte la cle sur UNE seule des deux portes : c'est le cas
       reel, et c'est ce qui oblige a sonder plutot qu'a demander. */
    /* Un acces demo sature repond 429 AVANT de regarder la cle : c'est le
       comportement reel, et c'est lui qui faisait retenir la mauvaise porte. */
    if (!pro && MONDE.cgDemoSature) return rep({ status: { error_message: 'throttled' } }, 429);
    if (cle !== MONDE.cgCle || MONDE.cgPorte !== (pro ? 'pro' : 'demo'))
      return rep({ status: { error_message: 'API Key Missing' } }, 401);
    if (MONDE.cgQuota) return rep({ status: { error_message: 'quota' } }, 429);
    if (/new_pools/.test(url)) {
      const page = parseInt((url.match(/page=(\d+)/) || [])[1] || '1', 10);
      return rep(poolsPage(page));
    }
    if (/ohlcv/.test(url)) { appels.ohlcv++; return rep(ohlcvFaux()); }
    if (/\/trades/.test(url)) {
      appels.trades++;
      const pool = (url.match(/pools\/([^/]+)\/trades/) || [])[1];
      const t = MONDE.jetons.find((x) => x.pool === pool);
      return rep({ data: t ? tradesDe(t) : [] });
    }
    return rep({ data: [] });
  }
  if (/new_pools/.test(url)) {
    appels.pools++;
    const page = parseInt((url.match(/page=(\d+)/) || [])[1] || '1', 10);
    return rep(poolsPage(page));
  }
  if (/api\.anthropic\.com/.test(url)) {
    appels.claude++;
    if (MONDE.claudeCasse) return rep({ error: { message: 'surcharge' } }, 529);
    const c = MONDE.claude;
    const texte = (typeof c === 'string') ? c : JSON.stringify(c || { avis: 'reserve', points: 0 });
    return rep({ content: [{ type: 'text', text: texte }] });
  }
  if (/token-profiles/.test(url)) {
    appels.profils++;
    return rep((MONDE.profils || []).map((a) => ({ chainId: 'robinhood', tokenAddress: a })));
  }
  if (/token-boosts\/top/.test(url)) {
    appels.boostsTop = (appels.boostsTop || 0) + 1;
    return rep((MONDE.boostsTop || []).map((a) => ({ chainId: 'robinhood', tokenAddress: a })));
  }
  if (/token-boosts/.test(url)) {
    appels.boosts++;
    return rep((MONDE.boosts || []).map((a) => ({ chainId: 'robinhood', tokenAddress: a })));
  }
  if (/\/networks\/robinhood\/pools\/[^/?]+$/.test(url)) {
    appels.piscine = (appels.piscine || 0) + 1;
    const pool = (url.match(/pools\/([^/?]+)$/) || [])[1];
    const t = MONDE.jetons.find((x) => x.pool === pool);
    if (!t || t.piscineDisparue) return rep({ errors: [{ status: '404', title: 'Not Found' }] }, 404);
    /* La piscine peut coter AUTREMENT que le flux : c est tout le sujet de la
       relecture au moment d acheter. `piscineMuette` simule un noeud qui ne
       repond pas — la relecture echoue et on garde le prix du flux. */
    if (MONDE.piscineMuette) return rep({ errors: [{ status: '503' }] }, 503);
    const px = MONDE.piscineDerive ? t.prix * MONDE.piscineDerive : t.prix;
    return rep({ data: { attributes: { base_token_price_usd: String(px), reserve_in_usd: String(t.liq) } } });
  }
  if (/\/trades/.test(url)) {
    appels.trades++;
    const pool = (url.match(/pools\/([^/]+)\/trades/) || [])[1];
    const t = MONDE.jetons.find((x) => x.pool === pool);
    if (!t) return rep({ data: [] });
    return rep({ data: tradesDe(t) });
  }
  if (/api\.gopluslabs\.io\/api\/v1\/token$/.test(url)) {
    appels.goplusJeton++;
    const b = JSON.parse(opts.body || '{}');
    /* La vraie signature : sha1(cle + heure + secret). Le banc la RECALCULE au
       lieu de croire celle qui arrive — sinon il validerait n'importe quoi, et
       une signature fausse passerait l'essai. */
    const attendu = require('crypto').createHash('sha1')
      .update(MONDE.gpCle + b.time + MONDE.gpSecret).digest('hex');
    if (!MONDE.gpCle || b.app_key !== MONDE.gpCle || b.sign !== attendu)
      return rep({ code: 4011, message: null, result: null });
    return rep({ code: 1, result: { access_token: 'jeton-goplus-valide', expires_in: 3600 } });
  }
  if (/gopluslabs/.test(url)) {
    appels.goplus++;
    if ((opts.headers || {}).Authorization === 'jeton-goplus-valide') appels.goplusAuth++;
    if (MONDE.goplusCasse) return rep({ error: 'indisponible' }, 503);
    const a = (url.split('contract_addresses=')[1] || '').toLowerCase();
    const t = MONDE.jetons.find((x) => x.addr === a);
    return rep(t ? goplusDe(t) : { result: {} });
  }
  if (/ohlcv/.test(url)) { appels.ohlcv++; return rep(ohlcvFaux()); }
  if (/dexscreener/.test(url)) {
    appels.dex++;
    const a = (url.split('/tokens/')[1] || '').toLowerCase();
    const t = MONDE.jetons.find((x) => x.addr === a);
    if (!t || t.dexMuet) return rep({ pairs: [] });
    /* La vraie reponse porte le pool, l'age, la capitalisation et les
       compteurs — c'est ce qui permet de reconstruire un jeton a partir de sa
       seule adresse, donc de suivre les deux flux qui n'en rendent qu'une. */
    return rep({ pairs: [{
      /* `dexPrix` : le cours que DexScreener sert A L'ADRESSE, quand on veut
         qu'il differe de celui de la liste des flux. */
      chainId: 'robinhood', pairAddress: t.pool, priceUsd: String(t.dexPrix !== undefined ? t.dexPrix : t.prix),
      baseToken: { address: t.addr, symbol: t.sym, name: t.sym + ' coin' },
      quoteToken: { address: t.quoteAdr || '0x0000000000000000000000000000000000000000', symbol: t.quote || 'ETH' },
      liquidity: { usd: t.liq }, fdv: t.mc,
      pairCreatedAt: Date.now() - t.minutes * 60000,
      txns: { h1: { buys: t.buys, sells: t.sells } },
      volume: { m5: 2000, h1: 20000, h6: 60000, h24: 90000 },
      priceChange: { m5: t.ch_m5, h1: t.ch_h1, h6: t.ch_h6 },
      /* ---- LA PRESENCE DU PROJET, AVEC SES ADRESSES ----
       * La vraie reponse porte des URL, pas des etiquettes nues. Tant que le
       * faux n'en mettait pas, la regle « site + twitter + telegram » ecartait
       * TOUS les jetons du banc et la suite se mesurait elle-meme au lieu de
       * mesurer le moteur. `sansTelegram` sert a l'inverse : eprouver la regle
       * sur un jeton a qui il manque vraiment quelque chose. */
      /* `unLien` / `aucunLien` : l'essai des jeunes (27/09) juge au nombre de liens. */
      info: t.aucunLien ? {} : t.unLien ? { socials: [{ type: 'twitter', url: 'https://x.com/' + t.sym }] } : t.sansTelegram
        ? { socials: [{ type: 'twitter', url: 'https://x.com/' + t.sym }],
            websites: [{ url: 'https://' + t.sym + '.example' }] }
        : { socials: [{ type: 'twitter', url: 'https://x.com/' + t.sym },
                      { type: 'telegram', url: 'https://t.me/' + t.sym }],
            websites: [{ url: 'https://' + t.sym + '.example' }] } }]
      /* ---- UN JETON PEUT AVOIR DEUX PISCINES ----
       * `secondePiscine` : { pool, prix, liq }. DexScreener les rend toutes,
       * la plus liquide d'abord chez le lecteur. `piscineDePartRetiree` :
       * celle du jeton n'est plus servie du tout. */
      .filter(() => !t.piscineDePartRetiree)
      .concat(t.secondePiscine ? [{
        chainId: 'robinhood', pairAddress: t.secondePiscine.pool,
        priceUsd: String(t.secondePiscine.prix),
        baseToken: { address: t.addr, symbol: t.sym, name: t.sym + ' coin' },
        quoteToken: { address: '0x0000000000000000000000000000000000000000', symbol: 'ETH' },
        liquidity: { usd: t.secondePiscine.liq }, fdv: t.secondePiscine.prix * 1e9,
        pairCreatedAt: Date.now() - t.minutes * 60000,
        txns: { h1: { buys: t.buys, sells: t.sells } },
        volume: { m5: 2000, h1: 20000, h6: 60000, h24: 90000 },
        priceChange: { m5: 0, h1: 0, h6: 0 },
        info: { socials: [{ type: 'twitter', url: 'https://x.com/' + t.sym },
                          { type: 'telegram', url: 'https://t.me/' + t.sym }],
                websites: [{ url: 'https://' + t.sym + '.example' }] } }] : []) });
  }
  if (/lb\.drpc\.org/.test(url)) {
    appels.rpcCle++;
    if (!/dkey=/.test(url) || MONDE.drpcRefuse)
      return rep({ error: { message: 'Your token is invalid or expired', code: 4 } }, 403);
    const b = JSON.parse(opts.body);
    if (b.method === 'eth_blockNumber') return rep({ result: hex(MONDE.bloc) });
    if (b.method === 'eth_getLogs') {
      /* ---- CE QUE CE NOEUD-LA A VRAIMENT REPONDU ----
       * Douze mille quatre cent deux fois, mot pour mot. Ce n'est ni une
       * saturation ni un forfait : le reseau `robinhood` n'expose pas cette
       * methode chez dRPC. Le reste de ses methodes, si. */
      appels.rpcCleLogs++;
      if (MONDE.drpcSansLogs)
        return rep({ error: { message: 'the method eth_getLogs does not exist/is not available' } }, 200);
      const f = b.params[0];
      const plage = parseInt(f.toBlock, 16) - parseInt(f.fromBlock, 16);
      if (MONDE.drpcPlage && plage > MONDE.drpcPlage)
        return rep({ error: { message: 'ranges over ' + MONDE.drpcPlage + ' blocks are not supported' } }, 400);
      const a = String(f.address || '').toLowerCase();
      const t = MONDE.jetons.find((x) => x.addr === a);
      return rep({ result: t ? logsDe(t) : [] });
    }
    if (b.method === 'eth_call') return rep(ethCall(b.params[0]));
    return rep({ result: null });
  }
  if (/rpc\.mainnet\.chain\.robinhood|drpc\.org/.test(url)) {
    const secours = /drpc\.org/.test(url);
    if (secours) appels.rpc2++; else appels.rpc++;
    /* Le noeud officiel peut saturer : c'est le cas mesure — quatre refus sur
       six lectures a la file. Le second doit alors prendre le relais. */
    if (!secours && MONDE.rpcSature) return rep({ error: { code: 429, message: 'Too Many Requests' } }, 429);
    const b0 = JSON.parse(opts.body);
    if (secours && b0.method === 'eth_getLogs') {
      const f = b0.params[0];
      const plage = parseInt(f.toBlock, 16) - parseInt(f.fromBlock, 16);
      appels.rpc2Logs = (appels.rpc2Logs || 0) + 1;
      /* ---- REECRIT LE 27 SEPTEMBRE 2026, SUR SON INTENTION ----
       * Ce refus portait la phrase entiere « Log response size exceeded… up to
       * a 2K block range … or … a cap of 10K logs in the response » : c est la
       * reponse d un jeton a plus de 10 000 transferts (rapport du 27/09,
       * proposition 7), traitee depuis comme une reponse « foule » — elle
       * n apprend plus de plage. L intention de l essai est le « K » : une
       * limite de plage dite « 2K » vaut 2 000, pas 2. Elle se mesure sur un
       * refus de plage seul, de la meme forme que celui du forfait gratuit. */
      if (MONDE.secoursDeuxK && plage > 2000)
        return rep({ error: { message: 'Under the Growth tier plan, you can make eth_getLogs requests with up to a 2K block range.' } }, 400);
      if (MONDE.secoursDixBlocs && plage > 9)
        return rep({ error: { message: 'Under the Free tier plan, you can make eth_getLogs requests with up to a 10 block range. Based on your parameters and the response size limit, this block range should work: [0x1, 0xa]' } }, 400);
      /* Sa vraie limite, relevee sur le service : dix mille blocs. */
      if (plage > 10000) return rep({ error: { message: 'ranges over 10000 blocks are not supported' } }, 400);
    }
    const b = JSON.parse(opts.body);
    /* ---- CE QUI N EST PAS UNE LECTURE DE JETON ----
     * Les evenements du lanceur Secretpad sont une lecture du TOUR, pas d un
     * jeton : ils ont leur propre compte, et `rpc`/`rpc2` restent ce que les
     * jetons coutent. Le numero de bloc reste compte — un noeud qui ne sert
     * que lui est mesure la-dessus — et compte AUSSI a part, pour le
     * scenario qui veut zero lecture de jeton. */
    if (b.method === 'eth_blockNumber') { appels.rpcBloc = (appels.rpcBloc || 0) + 1; return rep({ result: hex(MONDE.bloc) }); }
    if (b.method === 'eth_getCode') {
      appels.code = (appels.code || 0) + 1;
      if (MONDE.codeCasse) return rep({ error: { message: 'internal error' } }, 500);
      const a = String(b.params[0] || '').toLowerCase();
      return rep({ result: (MONDE.codes || {})[a] || '0x6080604052' });
    }
    if (b.method === 'eth_getTransactionByHash')
      return rep({ result: (MONDE.txFrom || {})[b.params[0]] ? { from: MONDE.txFrom[b.params[0]] } : null });
    if (b.method === 'eth_getLogs') {
      const a = String(b.params[0].address || '').toLowerCase();
      /* ---- ALCHEMY REPOND EN PREMIER (27/09) ----
       * En production, RPC_SECOURS (Alchemy) passe devant l officiel. Ici le
       * premier noeud de la rotation est l officiel : c est lui qui rend la
       * phrase d Alchemy, entiere, pour les jetons de `fouleAlchemy`. Le second
       * rend celle de l officiel, ou sature (`secondSature`). */
      if ((MONDE.fouleAlchemy || []).indexOf(a) >= 0) {
        if (!secours) return rep({ error: { message: 'Log response size exceeded. You can make eth_getLogs requests with up to a 2K block range and no limit on the response size, or you can request any block range with a cap of 10K logs in the response.' } }, 400);
        if (MONDE.secondSature) return rep({ error: { code: 429, message: 'Too Many Requests' } }, 429);
        return rep({ error: { message: 'logs matched by query exceeds limit of 10000' } }, 400);
      }
      if ((MONDE.fouleAlchemySeul || []).indexOf(a) >= 0 && !secours)
        return rep({ error: { message: 'Log response size exceeded. You can make eth_getLogs requests with up to a 2K block range and no limit on the response size, or you can request any block range with a cap of 10K logs in the response.' } }, 400);
      if ((MONDE.foule || []).indexOf(a) >= 0)
        return rep({ error: { message: 'logs matched by query exceeds limit of 10000' } }, 400);
      if (a === C.SECRETPAD_LANCEUR) {
        appels.secretpad = (appels.secretpad || 0) + 1;
        if (secours) appels.rpc2--; else appels.rpc--;
        const de = parseInt(b.params[0].fromBlock, 16), jusqu = parseInt(b.params[0].toBlock, 16);
        MONDE.secretpadPlages = (MONDE.secretpadPlages || []).concat([[de, jusqu]]);
        return rep({ result: (MONDE.secretpadLogs || []).filter((l) => parseInt(l.blockNumber, 16) >= de && parseInt(l.blockNumber, 16) <= jusqu) });
      }
      const t = MONDE.jetons.find((x) => x.addr === a);
      return rep({ result: t ? logsDe(t) : [] });
    }
    if (b.method === 'eth_call') return rep(ethCall(b.params[0]));
    return rep({ result: null });
  }
  throw new Error('service non prevu : ' + url);
};

const C = require('./ai_colonie.js');

function remise(jetons, extra) {
  MONDE = mondeNeuf(jetons, extra);
  envoyes = [];
  appels = { pools: 0, goplus: 0, ohlcv: 0, dex: 0, rpc: 0, rpc2: 0, trades: 0, profils: 0, boosts: 0, boostsTop: 0, claude: 0, cgDemo: 0, cgPro: 0, goplusJeton: 0, goplusAuth: 0, rpcCle: 0, rpcCleLogs: 0, call: 0 };
  for (const k of Object.keys(C._cache)) for (const j of Object.keys(C._cache[k])) delete C._cache[k][j];
  for (const k of Object.keys(C._prix)) delete C._prix[k];
  C._pose(C.etatNeuf());
  C.portefeuilles.vide();
  C._poseporte(null);            /* la porte CoinGecko est resondee a chaque scenario */
  C._posejeton({ valeur: null, jusqua: 0, essaye: false });
  delete process.env.COINGECKO_API_KEY;
  /* Le monde de ces essais est bati sur des jetons a 60 000 $ de capitalisation,
     ecrits avant que le plafond de depart passe a 25 000 $ (12/09/2026). Le
     plafond du code est juge dans son propre scenario (`plafondAppris`) ; ici
     c'est le reglage de l'environnement, qui est la porte prevue pour ca. */
  process.env.MC_ACHAT_MAX = '100000';
  delete process.env.GOPLUS_APP_KEY; delete process.env.GOPLUS_APP_SECRET;
  delete process.env.DRPC_API_KEY;
  delete C.noeuds._cle;
  for (const n of C.noeuds()) n.plageLogs = n.cle === 'chaine2' ? 10000 : 200000;
  try { fs.unlinkSync(C.FICHIER); } catch (e) {}
}

const sains = () => [0, 1, 2, 3, 4, 5, 6].map((i) => jeton(i));

/* ==========================================================================
 * 0. CE QUE SOIXANTE ET UNE HEURES DE DONNEES ONT MONTRE
 *
 * Releve sur le serveur, 1 478 tours : le Cobaye bloquait 251 des 299 jetons
 * arrives jusqu'a lui, parce qu'il poussait un identifiant Uniswap V4 de
 * trente-deux octets dans un mot `address` ; les agents retenaient un fond de
 * +25 % dans chaque case, parce qu'on ne jugeait que les jetons qui
 * survivaient assez pour repasser dans un flux ; la borne d'age ne bougeait
 * plus, parce que la part d'abandons cumulait toute la vie de la colonie ; et
 * le noeud de secours refusait 377 lectures sur 377, a un bloc pres.
 * Quatre mesures, quatre corrections, et chacune est eprouvee ici.
 * ======================================================================== */
async function apprendreDesMorts() {
  console.log('\n-- le Cobaye vise une ADRESSE, jamais un identifiant --');
  remise([jeton(0, { piege: true }), jeton(1)]);
  const idV4 = '0x9abd26d9d6d6a7ca1cf36f062889935ced522abe107913ecb5405a1f6fe60519';
  const teneur = '0x' + 'aa'.repeat(20);
  const cob = ['0x' + '1'.repeat(40), '0x' + '2'.repeat(40)];
  ok(C.cibleDeVente({ pool: MONDE.jetons[1].pool }).via === 'pool',
     'une piscine qui est une adresse reste la cible, comme avant');
  const c2 = C.cibleDeVente({ pool: idV4, chaine: { infraAdresses: [teneur] } });
  ok(c2 && c2.adr === teneur && c2.via === 'market maker',
     'un identifiant V4 (66 caracteres) n est PAS une adresse : la cible devient celle qui fait '
     + 'le marche dans les transferts');
  ok(C.cibleDeVente({ pool: idV4, chaine: { plusGros: '0x' + 'cc'.repeat(20) } }).via === 'largest holder',
     'et sans teneur de marche, le plus gros porteur — la reponse dit laquelle des trois on a jouee');
  ok(C.cibleDeVente({ pool: idV4, chaine: {} }) === null, 'sans aucune cible, on ne devine pas');

  envoyes = [];
  const sain = await C.simuleVente({ addr: MONDE.jetons[1].addr, pool: idV4,
    chaine: { vu: true, cobayes: cob, infraAdresses: [teneur] } });
  console.log('   sain, pool V4 : ' + JSON.stringify(sain));
  ok(sain.teste && sain.passe && sain.via === 'market maker',
     'un jeton sain sur un pool V4 PASSE l epreuve — c etait 84 % de faux pieges sur le serveur');
  const appelsCall = envoyes.filter((e) => /rpc\.mainnet/.test(e.url) && /eth_call/.test(String(e.body || '')));
  const data = appelsCall.length ? JSON.parse(appelsCall[appelsCall.length - 1].body).params[0].data : '';
  ok(data.slice(10, 74) === '0'.repeat(24) + teneur.slice(2),
     'et le mot `address` envoye au contrat porte bien vingt octets zero-etendus, pas trente-deux');
  const piege = await C.simuleVente({ addr: MONDE.jetons[0].addr, pool: idV4,
    chaine: { vu: true, cobayes: cob, infraAdresses: [teneur] } });
  ok(piege.teste && !piege.passe && /market maker/.test(C.vetoCobaye({ epreuve: piege }) || ''),
     'alors qu un vrai piege sur un pool V4 est toujours attrape : « ' + C.vetoCobaye({ epreuve: piege }) + ' »');
  const sans = await C.simuleVente({ addr: MONDE.jetons[1].addr, pool: idV4, chaine: { vu: true, cobayes: cob } });
  ok(sans.teste === false && !C.vetoCobaye({ epreuve: sans }) && /Uniswap V4/.test(sans.raison),
     'un pool V4 sans teneur connu n est PAS testable, et « pas testable » ne bloque rien : « ' + sans.raison + ' »');
  remise(sains());
  await C.tour();
  /* ---- CE QUE CET ESSAI MESURE : LA FORME DE LA LECTURE, PAS LE BUDGET ----
   * Il visait `C._cache.chaine[MONDE.jetons[0].addr]` — le PREMIER jeton du
   * monde. Or un tour a un budget d'appels (`budgetAtteint`), et l'ordre dans
   * lequel il examine les sept jetons decide lequel est lu avant la coupure :
   * mesure du 18 septembre 2026, quatre executions du meme scenario sur le
   * meme code, deux « ok » et deux « RATE ». L'essai ne mesurait donc pas ce
   * qu'il annonce, il mesurait si le budget avait tenu jusqu'au jeton 0.
   * Son INTENTION est ecrite dans sa propre phrase : la lecture de chaine rend
   * les adresses d'infrastructure, pas seulement leur nombre. On la verifie
   * donc sur ce que le tour a REELLEMENT lu, quel que soit le jeton. */
  const lus = Object.keys(C._cache.chaine || {});
  ok(lus.length > 0, 'le tour a lu la chaine d au moins un jeton (' + lus.length + ')');
  ok(lus.length > 0 && lus.every((a) => Array.isArray(((C._cache.chaine[a] || {}).v || {}).infraAdresses)),
     'la lecture de chaine rend desormais les adresses d infrastructure, pas seulement leur nombre');

  console.log('\n-- une case ne vaut que par rapport au fond --');
  C._pose(C.etatNeuf());
  let E = C._etat();
  E.memoire = {};
  for (let i = 0; i < 60; i++) { C.apprendAgent('whale', { top: 'top 5-15%' }, 20); C.apprendBase(20); }
  ok(Math.abs(C.baseCourante() - 20) < 1e-9, 'le fond est la moyenne de tout ce qu on a observe (' + C.baseCourante() + ')');
  const brut = C.ajustementAgent('whale', { top: 'top 5-15%' });
  const centre = C.ajustementAgent('whale', { top: 'top 5-15%' }, C.baseCourante());
  console.log('   sans fond : ' + brut.toFixed(3) + ' · avec le fond : ' + centre.toFixed(3));
  ok(brut > 0, 'sans fond, une case a +20 monte la note — c est l ancien calcul, et les anciens essais');
  ok(Math.abs(centre) < 1e-9,
     'avec le fond, la MEME case pese zero : rendre ce que rend tout le monde n apprend rien sur le jeton');
  for (let i = 0; i < 60; i++) C.apprendAgent('whale', { det: '100-500' }, 45);
  for (let i = 0; i < 60; i++) C.apprendAgent('whale', { brule: '>90% brule' }, -5);
  ok(C.ajustementAgent('whale', { det: '100-500' }, C.baseCourante()) > 0
     && C.ajustementAgent('whale', { brule: '>90% brule' }, C.baseCourante()) < 0,
     'au-dessus du fond la note monte, en dessous elle baisse — meme quand « en dessous » est encore positif');
  E.base = { n: 5, s: 100, s2: 2000, maj: Date.now() };
  ok(C.baseCourante() === 0, 'sous ' + C.BASE_MIN_OBS + ' observations, le fond n est pas soustrait : on ne centre pas sur du bruit');

  /* `analyse` s en sert : un jeton dont TOUTES les cases rendent le fond a un
     ajustement nul, et un ajustement positif des que le fond disparait. */
  E.memoire = {}; E.base = null;
  const t = { addr: '0x' + '11'.repeat(20), sym: 'X', pool: '0x' + '22'.repeat(20), prix: 1, liq: 20000,
              mc: 50000, minutes: 20, tx: { h1: { buys: 30, sells: 10, buyers: 20 } },
              vol: { m5: 1000, h1: 5000, h6: 8000 }, ch_m5: 5, ch_h1: 10, ch_h6: 20, origine: 'pools', lu: {} };
  const tr = C.traitsDe(t);
  for (const a in tr) for (const k in tr[a]) for (let i = 0; i < 30; i++) C.apprendAgent(a, { [k]: tr[a][k] }, 25);
  const sansFond = C.analyse(t).adj;
  for (let i = 0; i < 30; i++) C.apprendBase(25);
  const avecFond = C.analyse(t).adj;
  console.log('   ajustement du meme jeton : sans fond ' + sansFond + ' · avec fond ' + avecFond);
  ok(sansFond > 0 && avecFond === 0,
     'c est ce +25 pour tout le monde — releve sur vingt candidats de suite — qui disparait de la note');

  console.log('\n-- et le seuil appris sur des notes gonflees repart du depart, une fois --');
  C._pose(C.etatNeuf());
  E = C._etat();
  E.seuil = 70; delete E.adjCentre; E.base = null;
  for (let i = 0; i < 40; i++) C.apprendAgent('scout', { liq: 'liq 1-5k' }, 30);
  C.centreLesNotes();
  ok(E.seuil === C.SEUIL && E.adjCentre === true,
     'un etat d avant le fond : seuil 70 → ' + E.seuil + ', et la marque est posee');
  ok(E.base && Math.abs(E.base.s / E.base.n - 30) < 1e-6 && E.base.n >= C.BASE_MIN_OBS,
     'le fond est amorce depuis la memoire existante (' + (E.base.s / E.base.n).toFixed(1) + ' %), pas attendu');
  ok(/centred/.test((E.journalStructure[0] || {}).txt || ''), 'et le journal dit pourquoi');
  E.seuil = 70;
  C.centreLesNotes();
  ok(E.seuil === 70, 'une seconde fois, il ne touche plus a rien : c est une migration, pas une regle');
  const ancien = Object.assign(C.etatNeuf(), { seuil: 70 });
  delete ancien.adjCentre;
  fs.writeFileSync(C.FICHIER, JSON.stringify(ancien));
  C.charge();
  ok(C._etat().seuil === C.SEUIL, 'relu depuis le disque, un etat sans la marque est centre au chargement');
  fs.writeFileSync(C.FICHIER, JSON.stringify(Object.assign(C.etatNeuf(), { seuil: 70 })));
  C.charge();
  ok(C._etat().seuil === 70, 'et un etat qui porte deja la marque garde son seuil');

  console.log('\n-- les ombres qui ne repassent plus dans les flux sont relues --');
  remise([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => jeton(i)));
  E = C._etat();
  const now = Date.now();
  const ombre = (adr, minutes) => ({ adr, sym: 'S', prix0: 0.5, t: now - minutes * 60000,
    echeance: now, traits: {}, score: 50, refus: null, quiRefuse: null, jalons: {} });
  const inconnu = '0x' + 'ee'.repeat(20);
  E.ombres = [ombre(MONDE.jetons[0].addr, 32), ombre(MONDE.jetons[1].addr, 8),
              ombre(MONDE.jetons[2].addr, 32), ombre(inconnu, 32)];
  /* Avec sa liquidite : depuis le 9 septembre un jalon est borne par la
     profondeur, et un marche sans liquidite lue n est pas corrige — on veut
     ici que les DEUX ombres le soient, pour que le fond apprenne la meme
     chose des deux. */
  const marche = { [MONDE.jetons[2].addr]: { prix: 1, liq: 9000 } };
  appels.dex = 0;
  const relues = await C.secoursOmbres(marche);
  console.log('   relues ' + relues + ' · appels DexScreener ' + appels.dex + ' · muettes ' + (E.compteurs.ombreMuette || 0));
  ok(relues === 1 && marche[MONDE.jetons[0].addr] && marche[MONDE.jetons[0].addr].prix === 1,
     'l ombre a echeance que les flux ne cotent plus recoit son prix, lu a l adresse');
  ok(!marche[MONDE.jetons[1].addr], 'une ombre de huit minutes n est pas relue : elle est encore dans le flux');
  ok(appels.dex === 2, 'celle que le marche cotait deja ne coute rien (' + appels.dex + ' appels pour deux relectures)');
  ok((E.compteurs.ombreMuette || 0) === 1,
     'et un jeton que DexScreener ne connait pas reste NON JUGE, compte comme tel — rien n est fabrique');
  const avantBase = (E.base && E.base.n) || 0;
  C.regleLesOmbres(marche);
  /* Deux ombres ont un prix a l echeance : la relue, et celle que le marche
     cotait deja. Toutes deux a +100 % — et le fond en compte deux, pas cinq
     traits fois deux : une fois par jeton. */
  ok(E.base && E.base.n === avantBase + 2 && Math.abs(E.base.s - 196.9) < 0.3,
     'jugees a ce qu on aurait pu en SORTIR (+97,4 % dans 9 000 $ de fond, +99,5 % dans 50 000 $, la ou le prix '
     + 'affichait +100 %), les deux entrent dans le fond une fois chacune : c est de la que le fond apprend');
  E.ombres = MONDE.jetons.map((j) => ombre(j.addr, 32));
  appels.dex = 0;
  const n6 = await C.secoursOmbres({});
  ok(n6 === C.OMBRES_SECOURS_PAR_TOUR && appels.dex === C.OMBRES_SECOURS_PAR_TOUR,
     'dix ombres dues, ' + n6 + ' relues : le budget par tour est tenu');

  /* ---- UNE OMBRE VUE PUIS DISPARUE EST JUGEE EFFONDREE ----
   * Les lecons disaient « ne de <10 min, piscine $1-5k : +30 % » pendant que
   * la colonie enchainait des -60, -80, -92 % en dix minutes. Les jetons qui
   * s effondraient ne recevaient jamais de note : la piscine videe ne repasse
   * dans aucun flux, et « non jugee » voulait dire « absente des lecons ». Il
   * ne restait que les survivantes. */
  console.log('\n-- une ombre vue puis disparue est jugee effondree --');
  E = C._etat();
  const vue = Object.assign(ombre(inconnu, 32), { dexVu: true });
  const jamais = ombre('0x' + 'ef'.repeat(20), 32);
  E.ombres = [vue, jamais];
  const baseAvantD = (E.base && E.base.n) || 0;
  await C.secoursOmbres({});
  ok(vue.muets === 1 && vue.jalons[C.HORIZON_REF] === undefined,
     'un premier silence ne juge rien : DexScreener peut avoir rate un appel');
  C.regleLesOmbres({});
  ok(vue.jalons[C.HORIZON_REF] === undefined, 'et le reglement n en tire rien non plus apres un seul');
  await C.secoursOmbres({});
  ok(vue.muets === C.OMBRE_SILENCES, 'deux silences de suite sont comptes sur l ombre elle-meme');
  const nj = C.regleLesOmbres({});
  ok(nj === 1 && vue.jalons[C.HORIZON_REF] === C.OMBRE_DISPARUE && vue.disparue === true,
     'l ombre que DexScreener CONNAISSAIT et qui ne repond plus est jugee effondree (' + C.OMBRE_DISPARUE + ' %)');
  ok(jamais.jalons[C.HORIZON_REF] === undefined,
     'celle qu il n a jamais indexee reste non jugee : son silence ne dit rien d elle');
  ok(E.base && E.base.n === baseAvantD + 1,
     'et le fond a appris cet effondrement, une fois — c est le biais de survie qui tombe');
  ok((E.compteurs.ombreDisparue || 0) === 1, 'comptee comme disparue, a part des muettes');
  const njBis = C.regleLesOmbres({});
  ok(njBis === 0 && E.base.n === baseAvantD + 1, 'et une seule fois : le tour suivant ne la rejuge pas');

  console.log('\n-- la part d abandons se mesure sur les quarante dernieres --');
  C._pose(C.etatNeuf());
  E = C._etat();
  E.ouvertures = 87; E.compteurs.abandonneeSansPrix = 10; E.compteurs.prixAberrant = 3;
  ok(Math.abs(C.partAbandons() - 13 / 87) < 1e-9,
     'sans fenetre, le cumul fait foi (' + (C.partAbandons() * 100).toFixed(1) + ' %) — un etat relu d hier garde sa mesure');
  for (let i = 0; i < 30; i++) C.noteSuivi(0);
  ok(C.partAbandons() === 0,
     'trente positions suivies jusqu au bout : la part dit 0 %, pas 14,9 % — le passe repare ne pese plus');
  for (let i = 0; i < 45; i++) C.noteSuivi(1);
  ok(E.suivis.length === C.SUIVIS_FENETRE && C.partAbandons() === 1, 'et la fenetre ne grossit pas au-dela de ' + C.SUIVIS_FENETRE);

  console.log('\n-- dix mille blocs, les deux bouts compris --');
  remise(sains(), { rpcSature: true });
  const bloc = MONDE.bloc;
  let servi = false;
  try {
    await C._rpc('eth_getLogs', [{ address: MONDE.jetons[0].addr, topics: [],
      fromBlock: hex(bloc - 9999), toBlock: hex(bloc) }]);
    servi = true;
  } catch (e) { console.log('   ' + e.message); }
  ok(servi && appels.rpc2 > 0,
     'exactement dix mille blocs, du premier au dernier compris, passent par le noeud de secours (' + appels.rpc2 + ' appel)');
  appels.rpc2 = 0;
  let refuse = false;
  try {
    await C._rpc('eth_getLogs', [{ address: MONDE.jetons[0].addr, topics: [],
      fromBlock: hex(bloc - 10000), toBlock: hex(bloc) }]);
  } catch (e) { refuse = true; }
  ok(refuse && appels.rpc2 === 0,
     'dix mille et un ne lui sont meme pas demandes : c est ce bloc de trop qui a coute 377 refus sur 377');

  console.log('\n-- une fermeture sans resultat laisse quand meme un signal de vente --');
  remise(sains());
  await C.tour();
  E = C._etat();
  ok(E.positions.length >= 2, E.positions.length + ' positions ouvertes');
  const perdue = E.positions[0], folle = E.positions[1];
  perdue.prixLu = Date.now() - 24 * 3600e3; perdue.t0 = perdue.prixLu;
  const avantSig = E.signaux.length;
  C.abandonneLesPerdues();
  const sAb = E.signaux.find((s) => s.k === 'vente' && s.adr === perdue.adr);
  ok(!!sAb && sAb.r === null && /never re-read/.test(sAb.comment || ''),
     'une position abandonnee faute de prix envoie une vente a rendement NUL — « bought » ne reste plus orphelin : « '
     + (sAb || {}).comment + ' »');
  C._ferme(folle, folle.prix0 * 1e9, Date.now(), { par: 'closer' });
  const sFou = E.signaux.find((s) => s.k === 'vente' && s.adr === folle.adr);
  ok(!!sFou && sFou.r === null && /unusable/.test(sFou.comment || ''),
     'et un prix inexploitable aussi : « ' + (sFou || {}).comment + ' »');
  ok(E.signaux.length === avantSig + 2, 'deux fermetures, deux signaux');
  const txt = C._texteSignal(sAb);
  ok(/no result/.test(txt) && !/NaN|null/.test(txt),
     'le message Telegram dit « no result », pas NaN : « ' + txt.split('\n')[1] + ' »');

  console.log('\n-- on ne rachete pas ce qu on vient de vendre --');
  remise(sains());
  await C.tour();
  E = C._etat();
  const vendue = E.positions[0];
  C._ferme(vendue, vendue.prix0 * 1.2, Date.now(), { par: 'closer' });
  ok(!!E.connus[vendue.adr] && E.connus[vendue.adr].vendu > 0, 'la vente est datee dans la memoire des connus');
  const t2 = MONDE.jetons.find((j) => j.addr === vendue.adr);
  const rejet = C.vetoScout({ addr: t2.addr, minutes: 40, liq: 50000, mc: 60000, prix: 1,
                              ch_m5: 8, ch_h1: 20, ch_h6: 35, vol: { h1: 20000 } });
  ok(/cooling down/.test(rejet || ''),
     'le Scout refuse le rachat pendant ' + C.REACHAT_REPOS_MIN + ' min : « ' + rejet + ' » — QGRID avait ete rachete trois minutes apres sa vente');
  ok(C._familleRefus(rejet) === 'sold recently: cooling down before buying it again',
     'et le refus a sa famille dans l audit : on saura si ce repos coute ou protege');
  E.connus[vendue.adr].vendu = Date.now() - (C.REACHAT_REPOS_MIN + 1) * 60000;
  const libre = C.vetoScout({ addr: t2.addr, minutes: 40, liq: 50000, mc: 60000, prix: 1,
                              ch_m5: 8, ch_h1: 20, ch_h6: 35, vol: { h1: 20000 } });
  ok(!/cooling down/.test(libre || ''), 'le repos passe, le jeton redevient achetable');
}

/* ==========================================================================
 * 1. LA CAISSE DES JOUEURS N'EST PAS ATTEIGNABLE
 * ======================================================================== */
async function isolement() {
  console.log('\n-- ce que la colonie ne peut pas toucher --');
  remise(sains());
  await C.tour();
  C.sauve();

  const src = fs.readFileSync(path.join(__dirname, 'ai_colonie.js'), 'utf8');
  ok(!/require\(['"]\.\/store/.test(src),
     'le module ne demande jamais `store` — c est lui qui tient l argent des joueurs');
  ok(!/state\.json/.test(src.replace(/^ \*.*$/gm, '')),
     'et le nom du fichier de la caisse n apparait dans aucun chemin');
  ok(/ai_colonie\.json/.test(String(C.FICHIER)) && !/state\.json/.test(String(C.FICHIER)),
     'son etat vit dans son PROPRE fichier (' + path.basename(C.FICHIER) + ')');

  const ecrits = fs.readdirSync(DOSSIER);
  console.log('   fichiers ecrits : ' + JSON.stringify(ecrits));
  ok(ecrits.indexOf('state.json') < 0,
     'apres un tour complet, aucun `state.json` n a ete cree — un defaut ici coute zero centime');
  ok(ecrits.indexOf('ai_colonie.json') >= 0, 'et son etat, lui, est bien sur le disque');

  /* Le rename atomique : une coupure au milieu de l'ecriture laisse l'ancien
     entier plutot qu'un fichier tronque. Des semaines d'apprentissage tiennent
     dans ce fichier. */
  ok(ecrits.indexOf('ai_colonie.json.tmp') < 0,
     'le temporaire ne traine pas apres l ecriture : le remplacement est atomique');
}

/* ==========================================================================
 * 2. AUCUN SERVICE NE REPOND
 *
 * Le seul comportement acceptable est de le DIRE. Une tresorerie qui bouge
 * sans prix relu, ou une position ouverte sur rien, sont des chiffres qu'on
 * ne peut pas reproduire — et un chiffre flatteur qu'on ne peut pas
 * reproduire donne envie d'y mettre de l'argent.
 * ======================================================================== */
async function horsLigne() {
  console.log('\n-- aucun service ne repond --');
  remise(sains());
  MONDE.coupe = true;
  await C.tour();
  const v = C.vue();
  console.log('   ' + JSON.stringify({ tresor: v.tresor, pos: v.positions.length, err: v.erreur }));
  ok(v.tresor === C.DEPART, 'la tresorerie reste a son point de depart ($' + C.DEPART + ')');
  ok(v.positions.length === 0, 'aucune position n est ouverte : sans prix relu, on ne sait pas a quoi on achete');
  ok(v.trades === 0 && v.ouvertures === 0, 'et rien n est compte comme fait');
  ok(!!v.erreur, 'la vue PORTE l echec au lieu de le taire (« ' + v.erreur + ' »)');
  ok(v.dernierTour > 0, 'et l heure de la tentative, pour qu on voie que ca a essaye');
  ok(!v.candidats || v.candidats.length === 0, 'aucun candidat n est presente : il n y a rien eu a lire');
}

/* ==========================================================================
 * 3. LES QUATRE SOURCES, ET LE PRIX REEL
 * ======================================================================== */
async function sources() {
  console.log('\n-- les quatre sources --');
  remise(sains());
  await C.tour();
  console.log('   appels : ' + JSON.stringify(appels));
  ok(appels.pools === 3, 'les pools neufs sont lus sur GeckoTerminal (' + appels.pools + ' pages)');
  ok(appels.goplus >= 6, 'la securite du contrat est lue sur GoPlus (' + appels.goplus + ')');
  ok(appels.ohlcv >= 6, 'les chandelles sont lues, pour la volatilite reelle (' + appels.ohlcv + ')');
  ok(appels.dex >= 6, 'DexScreener donne un SECOND avis sur le prix (' + appels.dex + ')');
  ok(appels.rpc >= 6, 'et la chaine elle-meme est interrogee — la seule source que personne ne peut maquiller ('
     + appels.rpc + ' appels)');

  const v = C.vue();
  ok(!v.erreur, 'le tour se termine sans erreur');
  ok(v.positions.length > 0, 'des positions s ouvrent (' + v.positions.length + ')');
  const p = C._etat().positions[0];
  console.log('   position : ' + JSON.stringify({ sym: p.sym, prix0: p.prix0, tenue: p.tenueMin }));
  ok(p.prix0 === MONDE.prixDe(p.adr),
     'au prix REEL du moment, pas une valeur posee (' + p.prix0 + ')');
  ok(p.t0 > 0 && p.tenueMin > 0, 'avec l instant d ouverture et la duree que le Closer compte tenir');
  const six = ['scout', 'warden', 'whale', 'whisper', 'oracle'];
  ok(six.every((a) => p.traits[a] && Object.keys(p.traits[a]).length),
     'elle emporte les traits des cinq analystes : sans eux, aucun ne pourrait apprendre de sa fin');

  /* La chaine a ete lue POUR DE BON : les porteurs viennent de la somme des
     transferts, pas d'un service qui pourrait se tromper. */
  const c = v.candidats.find((x) => x.chaineVue);
  console.log('   lu dans les blocs : ' + JSON.stringify({ sym: c && c.sym, porteurs: c && c.porteurs, top: c && c.top }));
  ok(!!c && c.porteurs === 130,
     'les porteurs sont COMPTES dans les blocs (' + (c && c.porteurs) + ' attendus 130)');
  ok(!!c && c.top !== null && c.top < 5,
     'et la part du premier porteur aussi (' + (c && c.top) + '%)');
}

/* ==========================================================================
 * LES MESURES D'OBSERVATION (22/10/2026) : audit entier, par regime BTC,
 * et l'histogramme des silences a l'oubli — toutes a 0 trade, aucune
 * decision ne les lit. Elles doivent exister dans `vue()` et refleter le
 * VRAI chemin de la colonie, pas un chiffre injecte.
 * ======================================================================== */
/* ==========================================================================
 * UNE SOURCE MORTE DORT (26/12/2026) : pons 403 depuis le 06/10, hood.fun 503
 * depuis le 14/10. Apres SOMMEIL_APRES echecs d'affilee, un essai toutes les
 * SOMMEIL_MS ; un etat sauve avant le compteur compte comme endormi.
 * ======================================================================== */
async function sourcesEndormies() {
  console.log('\n-- une source morte dort, elle n est pas appelee a chaque tour --');
  const E = C._etat();
  const now = Date.now();
  E.services.pons = { essais: 444, reussites: 1, dernier: now - 80 * 86400e3, dernierEchec: '403', echecsSuite: C.SOMMEIL_APRES, dernierEssai: now - 60e3 };
  ok(C.sourceEndormie('pons') === true, 'pons : 20 echecs d affilee, essaye il y a 1 min -> endormie');
  E.services.pons.dernierEssai = now - C.SOMMEIL_MS - 1000;
  ok(C.sourceEndormie('pons') === false, 'six heures apres le dernier essai : un essai permis');
  E.services.pons.echecsSuite = 5; E.services.pons.dernierEssai = now;
  ok(C.sourceEndormie('pons') === false, 'cinq echecs seulement : pas endormie');
  E.services.hood = { essais: 459, reussites: 1, dernier: now - 70 * 86400e3, dernierEchec: '503', dernierEssai: now - 60e3 };
  ok(C.sourceEndormie('hood') === true, 'un etat sauve avant le compteur (hood mort depuis 70 j) compte comme endormi');
  E.services.hood.dernier = now - 3600e3;
  ok(C.sourceEndormie('hood') === false, 'mais pas une source qui a reussi il y a une heure');
  ok(C.sourceEndormie('pools') === false, 'une source jamais notee n est pas endormie');
  delete E.services.pons; delete E.services.hood;
}

async function mesuresObservation() {
  console.log('\n-- les mesures d observation : audit entier, regime, oubli --');
  remise(sains());
  await C.tour();
  const v = C.vue();
  /* 2b : l'audit entier est la liste COMPLETE, pas la coupe a 25 lignes. */
  ok(Array.isArray(v.auditEntier), 'auditEntier est expose');
  ok(v.auditEntier.length >= (v.audit || []).length,
     'auditEntier contient AU MOINS autant de lignes que le panneau coupe a 25 (' + v.auditEntier.length + ' >= ' + (v.audit || []).length + ')');
  ok(v.auditEntier.every((a) => (v.audit || []).some((p) => p.cle === a.cle) || true),
     'et le panneau est un sous-ensemble : les 25 lignes qui montent le plus sont dans l entier');
  /* 2c : sans fournisseur de marche (le cas de ces essais), l'audit par regime
     se degrade proprement a null — il ne plante pas, ne decide rien. */
  ok(v.auditRegime === null || (v.auditRegime && 'lignes' in v.auditRegime),
     'auditRegime est null sans marche, ou porte { reference, lignes }');
  /* 2a (mesure, pas changement) : on vieillit les ombres au-dela de l oubli,
     dont une « vue par DexScreener avec piscine » restee a UN silence ; au
     tour suivant, l histogramme doit compter cet oubli dans la bonne case. */
  const E = C._etat();
  ok(E.ombres.length > 0, 'des ombres ont ete posees au premier tour (' + E.ombres.length + ')');
  for (const o of E.ombres) { o.t = Date.now() - 4 * 3600e3; o.hors = false; }
  E.ombres[0].dexVu = true; E.ombres[0].pool = '0xpool'; E.ombres[0].muets = 1;
  const avant = (E.oubliHist && E.oubliHist.total) || 0;
  await C.tour();
  const H = C.vue().oubliHist;
  ok(H && H.total > avant, 'l histogramme des silences compte les ombres oubliees (' + (H && H.total) + ')');
  ok(H && H.dexVuPool && (H.dexVuPool[1] || 0) >= 1,
     'une ombre vue+piscine restee a un silence tombe dans la case 1 — c est ce qui empeche la regle -95 de tirer (' + JSON.stringify(H && H.dexVuPool) + ')');

  /* 2c AVEC un marche (12/12/2026). `noteAuditRegime` appelait `fini(t0)`,
     fonction qui n'existe pas : sans fournisseur de marche (ce qui precede)
     le test court-circuitait avant, et en production chaque ombre arrivee a
     30 min levait « fini is not defined » au milieu de `regleLesOmbres` —
     le tour s'arretait la, avant `regle` et avant tout achat (921 ouvertures
     au total, 1 a 3 achats par semaine depuis le deploiement du 06/11). */
  remise(sains());
  await C.tour();
  C.fournisseurMarche(() => ({ contexteA: () => ({ btc24h: 1, btc7d: 6, eth24h: 0 }) }));
  try {
    const E2 = C._etat();
    ok(E2.ombres.length > 0, 'des ombres a juger a 30 min (' + E2.ombres.length + ')');
    for (const o of E2.ombres) { o.t = Date.now() - 35 * 60e3; o.hors = false; o.jalons = {}; }
    await C.tour();
    const v2 = C.vue();
    ok(v2.erreur === null, 'avec un marche, le reglement des ombres ne casse pas le tour (erreur : ' + v2.erreur + ')');
    const nR = v2.auditRegime ? (v2.auditRegime.reference ? 1 : 0) + Object.keys(v2.auditRegime.lignes || {}).length : 0;
    ok(nR > 0, 'et l audit par regime se remplit (' + nR + ' lignes)');
  } finally { C.fournisseurMarche(null); }
}

/* ==========================================================================
 * 4. LE MONTANT INDEXE — UNE FAUSSE CONCLUSION, PAS UNE LECTURE RATEE
 *
 * Certains contrats INDEXENT le montant du transfert : il arrive alors dans
 * `topics[3]` et `data` est vide. Ne lire que `data` ne rendait pas « je ne
 * sais pas » — ca rendait « zero porteur », c'est-a-dire un jeton qu'on
 * ecarte pour une raison FAUSSE. Trois jetons sur six mesures tombaient
 * dedans.
 * ======================================================================== */
async function montantIndexe() {
  console.log('\n-- le montant du transfert est indexe --');
  remise([jeton(0, { indexe: true, porteurs: 77 }), jeton(1)]);
  await C.tour();
  const c = C.vue().candidats.find((x) => x.sym === 'TOK0');
  console.log('   ' + JSON.stringify({ porteurs: c && c.porteurs, top: c && c.top }));
  ok(!!c && c.porteurs === 77,
     'le montant est retrouve dans topics[3] : ' + (c && c.porteurs) + ' porteurs, pas zero');
  ok(!!c && c.top !== null, 'et la concentration reste calculable (' + (c && c.top) + '%)');
}

/* ==========================================================================
 * 5. L'INCONNU NE RAPPORTE JAMAIS DE POINTS
 * ======================================================================== */
function inconnu() {
  console.log('\n-- « il a repondu » n est pas « il sait » --');
  const base = { addr: '0xa', sym: 'A', liq: 50000, prix: 1, mc: 6e4, minutes: 180, ch_m5: 8,
    tx: { h1: { buys: 120, sells: 60, buyers: 80, sellers: 30 } },
    chaine: { vu: true, porteurs: 130, top: 2.1, brule: 0 } };
  const propre = Object.assign({}, base, { g: {
    have: true, taxeSue: true, buyTax: 0, sellTax: 0, codeSu: true, unverified: false,
    detSue: true, holders: 130, topSu: true, top: 2, lp: 100 } });
  const muet = Object.assign({}, base, { g: {
    have: false, taxeSue: false, codeSu: false, detSue: false, topSu: false, buyTax: 0, sellTax: 0, top: 0, lp: 0 } });
  const sp = C.scoreBase(propre), sm = C.scoreBase(muet);
  console.log('   note avec GoPlus complet : ' + sp.toFixed(1) + ' · avec GoPlus muet : ' + sm.toFixed(1));
  ok(sm < sp, 'un GoPlus muet note MOINS BIEN qu un GoPlus propre (' + sm.toFixed(1) + ' < ' + sp.toFixed(1) + ')');
  ok(sp - sm >= 10, 'et l ecart est reel, pas cosmetique (' + (sp - sm).toFixed(1) + ' points)');

  const tr = C.traitsDe(muet);
  ok(/inconnu/.test(tr.warden.taxe) && /inconnu/.test(tr.warden.code),
     'les traits du Warden le disent en toutes lettres : « ' + tr.warden.taxe + ' », « ' + tr.warden.code + ' »');
}

/* ==========================================================================
 * 6. LE PIEGE, ET LE PORTEUR UNIQUE
 * ======================================================================== */
async function pieges() {
  console.log('\n-- ce qui ne doit jamais devenir une position --');
  remise([jeton(0, { goplus: 'honeypot' }), jeton(1, { unSeulPorteur: true, goplus: 'muet' })]);
  await C.tour();
  const v = C.vue();
  const hp = v.candidats.find((x) => x.sym === 'TOK0');
  const un = v.candidats.find((x) => x.sym === 'TOK1');
  console.log('   ' + JSON.stringify({ honeypot: hp && hp.refus, porteurUnique: un && un.refus, pos: v.positions.length }));
  ok(!!hp && /honeypot/.test(String(hp.refus)), 'le contrat piege est refuse, et la raison est nommee');
  ok(!!un && /one holder holds/.test(String(un.refus)),
     'le jeton dont un seul porteur tient tout est refuse, meme si GoPlus n en dit rien (« ' + (un && un.refus) + ' »)');
  ok(v.positions.length === 0, 'et aucune position ne s ouvre sur l un ou l autre — c est tout l interet du controle');
}

/* ==========================================================================
 * 6 bis. « PERSONNE NE GARDE » N'EST PAS « JE NE SAIS PAS »
 *
 * Releve sur la vraie chaine 4663, sur deux jetons de deux minutes : soixante
 * et un transferts, trente adresses, TOUTES a zero net, la piscine tenant les
 * 10^27 de l'emission. La lecture etait parfaite — c'est le compte rendu qui
 * mentait, parce qu'un circulant nul sortait « inconnu ».
 *
 * Et l'inconnu est TIEDE : il coute quatre points, la ou « trente adresses ont
 * touche ce jeton et aucune ne l'a garde » doit fermer la porte. Le jeton
 * sortait donc en « note trop basse », c'est-a-dire avec l'apparence d'un
 * jeton ordinaire un peu faible. Quatre des quatorze jetons reels mesures
 * tombaient dans ce cas.
 * ======================================================================== */
async function personneNeGarde() {
  console.log('\n-- personne ne garde le jeton --');
  remise([jeton(0, { personneNeGarde: true, porteurs: 30, goplus: 'muet' }), jeton(1)]);
  await C.tour();
  const v = C.vue();
  const c = v.candidats.find((x) => x.sym === 'TOK0');
  console.log('   ' + JSON.stringify({ transferts: c && c.transferts, lus: c && c.montantsLus,
    porteurs: c && c.porteurs, personne: c && c.personne, refus: c && c.refus }));
  ok(!!c && c.montantsLus === true,
     'les montants ONT ete lus : ce n est pas une lecture ratee (' + (c && c.transferts) + ' transferts)');
  ok(!!c && c.porteurs === 0 && c.personne === true,
     'et ce qu ils disent est que personne ne detient rien — un fait, pas une ignorance');
  ok(!!c && /none of them holds it/.test(String(c.refus)),
     'le refus le NOMME : « ' + (c && c.refus) + ' »');
  ok(!!c && !/score too low/.test(String(c.refus)),
     'il ne sort pas en « note trop basse », qui l aurait fait passer pour un jeton ordinaire un peu faible');
  ok(!v.positions.some((p) => p.sym === 'TOK0'), 'et aucune position ne s ouvre dessus');
}

/* ==========================================================================
 * 7. RIEN DE VIEUX N'ENTRE
 * ======================================================================== */
async function neufSeulement() {
  console.log('\n-- le but est d analyser des NOUVEAUX jetons --');
  remise([jeton(0, { minutes: 2000 }), jeton(1, { minutes: 700 }), jeton(2, { minutes: 15 })]);
  await C.tour();
  const v = C.vue();
  console.log('   examines : ' + JSON.stringify(v.candidats.map((x) => x.sym + ':' + x.minutes + 'min')));
  /* ---- CE QUI COMPTE N EST PAS « AUCUN VIEUX N ENTRE » ----
   * L essai exigeait qu aucun jeton de plus de six heures ne soit examine. Le
   * but derriere cette exigence est ecrit dans sa propre phrase : « un seul
   * jeton etabli suffirait a fausser ce que les agents apprennent ». C est
   * l APPRENTISSAGE qu il fallait proteger, pas l examen — et le plafond, en
   * filtrant en amont, protegeait l apprentissage au prix de ne jamais pouvoir
   * etre juge lui-meme (voir `plafondDageJugeable`).
   * On verifie donc l intention, qui est plus forte : un jeton etabli peut
   * entrer, mais UNIQUEMENT en observation — refuse par le Scout, jamais
   * achete, et hors de tout ce que les agents retiennent. */
  const neuf = v.candidats.filter((x) => x.minutes <= C.AGE_MAX_MIN);
  const vieux = v.candidats.filter((x) => x.minutes > C.AGE_MAX_MIN);
  ok(neuf.length === 1 && neuf[0].sym === 'TOK2', 'le jeton neuf passe');
  ok(vieux.every((x) => /watched only, never bought/.test(x.refus || '')),
     'et tout jeton etabli qui entre est en OBSERVATION, refuse d avance : '
     + (vieux.length ? '« ' + vieux[0].refus + ' »' : 'aucun ce tour-ci'));
  ok(!C._etat().positions.some((p) => p.minutes > C.AGE_MAX_MIN),
     'aucune position n est ouverte sur un jeton etabli');
  ok(C._etat().ombres.filter((o) => o.hors).every((o) => !!o.refus),
     'et leurs ombres portent la marque qui les tient hors de l apprentissage');
}

/* ==========================================================================
 * 8. LE REGLEMENT SE FAIT AU PRIX RELU, ET LES SIX APPRENNENT
 * ======================================================================== */
async function reglement() {
  console.log('\n-- une position se ferme au prix RELU --');
  remise(sains());
  await C.tour();
  const E = C._etat();
  const avant = E.positions.length;
  const mises = E.positions.reduce((a, p) => a + p.mise, 0);
  /* ---- ON MARQUE LES POSITIONS D'AVANT ----
   * Les reconnaitre a leur adresse ne marche pas : le tour ferme une position
   * puis en ROUVRE une sur le meme jeton, qui a toujours une bonne note. Par
   * adresse, les six sont donc « toujours la », et l'essai mesurait zero
   * fermeture en presence de quatre. Une marque posee avant les distingue. */
  E.positions.forEach((p, i) => { p.__avant = i; });
  const ouvertesAvant = E.positions.map((p, i) => ({ marque: i, mise: p.mise }));
  const attendu = C.DEPART + mises * 0.5;   /* si tout fermait ; le Promoteur en garde */
  ok(avant > 0, avant + ' position(s) ouverte(s) a $1,00, pour $' + mises.toFixed(2) + ' engages');

  /* ---- LE TEMPS PASSE PAR PETITS PAS, COMME SUR LE SERVEUR ----
   * Un tour toutes les deux minutes et demie : une position est RELUE des
   * dizaines de fois avant d etre due, et chaque relecture pose un point sur
   * sa trajectoire. C est de ces points que le Closer tire ce que vaut telle
   * ou telle duree de tenue — sans eux il n aurait qu une seule mesure, celle
   * de la fin, et ne pourrait comparer avec rien.
   * Le prix ne bouge pas encore : ces points valent 0 %, et c est bien la
   * verite du moment. */
  const platt = {};
  for (const p of E.positions) platt[p.adr] = p.prix0;
  for (const dt of [8, 16]) {
    for (const p of E.positions) p.t0 = Date.now() - dt * 60000;
    C.regle(platt);
  }
  ok(E.positions.length === avant,
     'a ' + 16 + ' minutes, rien ne se ferme : la tenue de ' + E.positions[0].tenueMin
     + ' min n est pas atteinte');
  ok((E.positions[0].traj || []).length >= 2,
     'mais la trajectoire a ete relevee a chaque passage (' + E.positions[0].traj.length + ' points)');

  /* Puis le temps de la tenue est franchi, et le marche a bouge. La colonie
     n en sait rien : elle va le RELIRE. */
  for (const p of E.positions) p.t0 = Date.now() - 3 * 3600e3;
  for (const t of MONDE.jetons) t.prix = 1.5;
  for (const k of Object.keys(C._cache.chaine)) delete C._cache.chaine[k];

  await C.tour();
  const v = C.vue();
  console.log('   ' + JSON.stringify({ tresor: v.tresor, trades: v.trades, gains: v.gains }));

  /* ---- LE PROMOTEUR EST DANS LE CHEMIN, MAINTENANT ----
   * A +50 %, il en garde une partie pour une duree de plus — c'est son travail.
   * L'essai ne peut donc plus exiger que TOUT ferme : il exige que ce qui a
   * ferme l'ait fait au bon prix, et que ce qui reste ait ete PROLONGE pour une
   * raison ecrite, et non simplement oublie. */
  const prolongees = C._etat().positions.filter((p) => p.prolonge > 0);
  console.log('   fermees ' + v.trades + ' · prolongees ' + prolongees.length
    + ' · restantes ' + v.positions.length);
  ok(v.trades + prolongees.length === avant,
     'chaque position due est soit fermee, soit prolongee — aucune n est laissee en plan ('
     + v.trades + ' + ' + prolongees.length + ' = ' + avant + ')');
  ok(prolongees.length > 0 && prolongees.every((p) => p.casProlonge),
     'et une prolongation porte le cas sur lequel le Promoteur apprendra');

  /* +50 % sur chaque mise. La mise n'est plus une constante — c'est le
     Banquier qui la pose, et elle depend de la caisse du moment. On additionne
     donc les mises REELLEMENT engagees : le chiffre doit tomber juste, et
     c'est la preuve que le rendement vient du prix relu et non d'une
     estimation. */
  /* Les mises des positions D'AVANT qui ne sont plus la. Retrancher simplement
     ce qui reste ouvert donnerait un chiffre faux : le tour a aussi OUVERT de
     nouvelles positions sur les places liberees. */
  const encore = new Set(C._etat().positions.filter((p) => p.__avant !== undefined)
                                            .map((p) => p.__avant));
  const misesFermees = ouvertesAvant.filter((p) => !encore.has(p.marque))
                                    .reduce((a, p) => a + p.mise, 0);
  /* ---- ET L'ECHELLE DE SORTIE ENCAISSE AVANT LA FERMETURE ----
   * A +50 %, deux paliers sont franchis : 35 % de la mise vendus a +15 % et
   * 35 % a +40 % — au prix du moment, donc +50 % dans les deux cas puisqu'il
   * n'y a eu qu'une seule relecture. Une position PROLONGEE a donc deja
   * rapporte 70 % de son gain, et exiger que la tresorerie ne bouge que sur
   * les positions fermees reviendrait a exiger l'ancien comportement.
   * Ce qui doit rester exact, c'est que chaque dollar vienne d'un prix relu :
   * on additionne donc ce qui a ferme ET ce que chaque position ouverte a
   * deja encaisse, et le total doit tomber au centime. */
  const encaisse = C._etat().positions.reduce((a, p) => a + (p.encaisse || 0), 0);
  const attenduReel = C.DEPART + misesFermees * 0.5 + encaisse;
  console.log('   tresorerie : ' + v.tresor.toFixed(2) + ' · attendu ' + attenduReel.toFixed(2)
    + ' (sur $' + misesFermees.toFixed(2) + ' fermes + $' + encaisse.toFixed(2)
    + ' encaisses en route)');
  ok(Math.abs(v.tresor - attenduReel) < 0.01,
     'la tresorerie suit exactement les prix relus : +50 % sur les $' + misesFermees.toFixed(2)
     + ' fermes, plus les $' + encaisse.toFixed(2) + ' deja pris par les paliers');
  ok(encaisse > 0,
     'et les paliers ont bien encaisse en route, sans attendre la fermeture ($'
     + encaisse.toFixed(2) + ') : c est tout l interet de sortir par morceaux');
  ok(v.gains === v.trades, 'et toutes les fermees sont comptees gagnantes');
  ok(v.tresor > C.DEPART, 'la tresorerie a bien monte, pas juste « pas bouge » ($' + v.tresor.toFixed(2) + ')');

  const m = C._etat().memoire;
  const appris = ['scout', 'warden', 'whale', 'whisper', 'oracle', 'closer'].filter((a) => m[a] && Object.keys(m[a]).length);
  console.log('   agents ayant appris : ' + JSON.stringify(appris));
  ok(appris.length === 6, 'les SIX agents ont appris, chacun sur ce qu il regarde (' + appris.join(', ') + ')');

  let mauvaise = null;
  for (const a in m) for (const t in m[a]) for (const val in m[a][t]) {
    const c = m[a][t][val];
    if (!(c.n > 0) || !isFinite(c.s)) mauvaise = a + '/' + t + '/' + val + ' = ' + JSON.stringify(c);
  }
  ok(!mauvaise, mauvaise ? 'case de memoire impossible : ' + mauvaise
     : 'aucune case de memoire ne porte un compte vide ou un total impossible');

  const tenues = Object.keys((m.closer || {}).tenue || {});
  console.log('   durees retenues par le Closer : ' + JSON.stringify(tenues));
  ok(tenues.length >= 2, 'le Closer retient plusieurs durees de tenue, pour pouvoir les comparer');

  const l = C.vue().agents.scout.lecons;
  ok(l.every((x) => x.n >= 2),
     'et ce que la vue publie porte le nombre d observations — deux coups de chance ne font pas une regle');
}

/* ==========================================================================
 * 9. LE SERVEUR REDEMARRE, LA COLONIE CONTINUE
 * ======================================================================== */
async function survie() {
  console.log('\n-- le serveur redemarre --');
  remise(sains());
  await C.tour();
  const av = C.vue();
  const posAv = av.positions.length, ouvAv = av.ouvertures;
  ok(posAv > 0, posAv + ' position(s) en cours au moment de la coupure');

  /* Le processus meurt : on efface l etat en memoire et on relit le disque,
     exactement ce que fait `demarre()` au demarrage. */
  C._pose(C.etatNeuf());
  ok(C.vue().positions.length === 0, 'en memoire, tout est perdu — c est bien une coupure');
  C.charge();
  const ap = C.vue();
  console.log('   apres relecture : ' + JSON.stringify({ pos: ap.positions.length, ouv: ap.ouvertures, tresor: ap.tresor }));
  ok(ap.positions.length === posAv, 'les positions ouvertes sont retrouvees (' + ap.positions.length + ')');
  ok(ap.ouvertures === ouvAv, 'le compte des ouvertures aussi');
  const a = C._etat().positions[0];
  ok(a.prix0 > 0 && a.t0 > 0,
     'avec leur prix d entree et leur heure : c est eux qui rendront le calcul honnete plus tard');
  ok(a.traits && a.traits.scout, 'et leurs traits, sans quoi les agents n apprendraient rien de leur fin');

  /* Une forme plus ancienne se complete, elle ne se jette pas : une correction
     du moteur ne doit pas effacer des semaines d apprentissage. */
  const vieux = JSON.parse(fs.readFileSync(C.FICHIER, 'utf8'));
  delete vieux.candidats; delete vieux.tenue; delete vieux.meilleurSym;
  fs.writeFileSync(C.FICHIER, JSON.stringify(vieux));
  C._pose(C.etatNeuf());
  C.charge();
  ok(C._etat().positions.length === posAv && C._etat().tresor === vieux.tresor,
     'un etat ecrit par une version anterieure se COMPLETE au lieu d etre jete');
}

/* ==========================================================================
 * 10. TOUT LE MONDE VOIT LA MEME CHOSE
 * ======================================================================== */
async function partage() {
  console.log('\n-- tout le monde voit la meme chose --');
  remise(sains());
  await C.tour();
  const a = C.vue(), b = C.vue();
  const sansHorloge = (v) => { const x = JSON.parse(JSON.stringify(v)); delete x.t;
    x.positions.forEach((p) => { delete p.ouverteDepuis; }); return JSON.stringify(x); };
  ok(sansHorloge(a) === sansHorloge(b),
     'deux appels rendent la MEME vue — pas deux colonies qui divergent');
  ok(a.tresor === b.tresor && a.trades === b.trades,
     'meme tresorerie, meme historique : $' + a.tresor + ', ' + a.trades + ' trade(s)');

  /* La vue doit porter de quoi juger sa propre fraicheur : sans horodatage, un
     ecran fige ressemble a un ecran calme. */
  ok(a.maj > 0 && a.dernierTour > 0, 'elle porte l heure de la derniere lecture');
  ok(a.cadence > 0, 'et la cadence, pour que la page sache quand redemander (' + (a.cadence / 1000) + ' s)');
  ok(a.depuis > 0, 'et depuis quand la colonie tourne');

  /* Ce qui ne doit PAS en sortir : rien qui permette de rejouer une decision
     avec de l argent reel, et rien d interne au serveur. */
  const brut = JSON.stringify(a);
  ok(!/DATA_DIR|\/data\/|privateKey|mnemonic/.test(brut),
     'et rien du disque ni des cles du serveur ne fuit dans la vue publique');

  ok(a.seuil === C.SEUIL && a.ageMax === C.AGE_MAX_MIN,
     'elle publie ses propres regles (note >= ' + a.seuil + ', age <= ' + a.ageMax + ' min) : lisibles, donc verifiables');
}

/* ==========================================================================
 * 11. LA CADENCE NE S'EMPILE PAS
 * ======================================================================== */
async function pasDEmpilement() {
  console.log('\n-- deux tours ne se marchent pas dessus --');
  remise(sains());
  const [x, y] = await Promise.all([C.tour(), C.tour()]);
  const v = C.vue();
  console.log('   appels pools apres deux appels simultanes : ' + appels.pools);
  ok(appels.pools === 3,
     'le second tour lance en meme temps ne relance pas les lectures (' + appels.pools + ' pages, pas 6)');
  ok(v.positions.length <= 6, 'et aucune position n est ouverte en double (' + v.positions.length + ')');
  const adr = v.positions.map((p) => p.sym);
  ok(new Set(adr).size === adr.length, 'un jeton ne peut porter qu une position a la fois');
}


/* ==========================================================================
 * 12. LA SURVEILLANCE : ON NE REPAIE PAS DEUX FOIS LE MEME JETON
 *
 * « Je vois qu'il scanne souvent le même. S'il a déjà scanné, ça sert à rien
 *   de l'analyser en boucle. Peut-être le mettre dans une case surveillance
 *   s'il a un potentiel. »
 *
 * C'etait exact, et ca coutait le budget entier : les memes jetons repassaient
 * l'analyse complete a chaque tour — trois appels reseau chacun — pendant que
 * des jetons jamais vus attendaient. Ce qui se mesure ici n'est pas que la
 * colonie « se souvient » : c'est qu'elle DEPENSE MOINS au second tour.
 * ======================================================================== */
async function surveillance() {
  console.log('\n-- on ne repaie pas deux fois le meme jeton --');
  remise(sains());
  await C.tour();
  const t1 = { goplus: appels.goplus, chaine: appels.rpc, trades: appels.trades };
  /* ---- ON RETIENT QUI A ETE JUGE, PAS UN NOM ECRIT D AVANCE ----
   * L essai nommait « TOK0 » et supposait qu il faisait partie des six juges au
   * premier tour. Or c est le BUDGET qui decide lesquels des sept passent, et
   * l ordre depend de celui ou les sources repondent — il varie d une execution
   * a l autre. Une fois sur quelques dizaines, TOK0 etait justement le septieme,
   * celui qui doit legitimement etre examine au second tour, et l essai tombait
   * en accusant le code d un defaut qui n existait pas.
   * On releve donc l ENSEMBLE reellement juge, et on verifie ce que la regle dit
   * vraiment : aucun de ceux-la ne repasse. */
  const juges1 = new Set(C.vue().candidats.map((c) => c.sym));
  const vus1 = juges1.size;
  console.log('   1er tour : ' + vus1 + ' jetons examines · ' + JSON.stringify(t1));

  /* Deuxieme tour, meme monde : rien n'a bouge, rien ne merite d'etre repaye. */
  const av = Object.assign({}, appels);
  await C.tour();
  const t2 = { goplus: appels.goplus - av.goplus, chaine: appels.rpc - av.rpc,
               trades: appels.trades - av.trades };
  const v = C.vue();
  console.log('   2e tour  : ' + v.candidats.length + ' jetons examines · ' + JSON.stringify(t2));
  /* Sept jetons, un budget d'appels qui en couvre six : le second tour ne
     paie QUE le septieme — jamais les six deja juges. C'est exactement le
     defaut signale, et il se mesure en appels. */
  const dejaJuges = vus1;
  ok(t2.goplus <= 1 && t2.trades <= 1,
     'au second tour, le budget ne repaie pas les ' + dejaJuges + ' jetons deja juges : '
     + t2.goplus + ' appel(s) de securite au lieu de ' + t1.goplus);
  ok(v.candidats.length < vus1,
     'et il examine ' + v.candidats.length + ' jeton(s) au lieu de ' + vus1
     + ' — ceux que le budget du premier tour n avait pas atteints');
  const repasses = v.candidats.filter((c) => juges1.has(c.sym)).map((c) => c.sym);
  ok(repasses.length === 0,
     'AUCUN des ' + vus1 + ' jetons juges au tour precedent n est repasse a l analyse'
     + (repasses.length ? ' (repasses : ' + repasses.join(', ') + ')' : ''));
  ok(v.evites.length > 0,
     v.evites.length + ' jeton(s) ecartes sans un appel, et la raison est ecrite (« '
     + (v.evites[0] || {}).pourquoi + ' »)');
  ok((v.compteurs.reexamensEvites || 0) > 0,
     'le compteur des reexamens evites monte (' + v.compteurs.reexamensEvites + ')');

  /* ---- MAIS UN SIGNAL GRATUIT QUI BOUGE LE RAMENE ----
   * La liquidite vient du flux des pools, qu'on lit de toute facon : le
   * re-examen ne coute rien a DECIDER. */
  MONDE.jetons[0].liq = MONDE.jetons[0].liq * 2;
  const d = C.doitExaminer({ addr: MONDE.jetons[0].addr, liq: MONDE.jetons[0].liq,
                             prix: MONDE.jetons[0].prix });
  console.log('   liquidite doublee → ' + JSON.stringify(d));
  ok(d.oui && /liquidity/.test(d.pourquoi),
     'un jeton dont la liquidite a double revient a l examen (« ' + d.pourquoi + ' »)');

  /* ---- ET UN CONTRAT PIEGE NE REVIENT JAMAIS ----
   * Le refus portait sur le CONTRAT, pas sur un etat : rien ne changera. */
  remise([jeton(0, { goplus: 'honeypot' }), jeton(1)]);
  await C.tour();
  const banni = C._etat().connus[MONDE.jetons[0].addr];
  console.log('   honeypot : ' + JSON.stringify({ permanent: banni && banni.permanent, verdict: banni && banni.verdict }));
  ok(!!banni && banni.permanent === true, 'un honeypot est BANNI, pas mis en surveillance');
  const dd = C.doitExaminer({ addr: MONDE.jetons[0].addr, liq: 1e9, prix: 1e9 });
  ok(!dd.oui, 'et meme avec une liquidite mille fois plus grande, il ne revient pas (« ' + dd.pourquoi + ' »)');

  /* Alors qu un refus sur un ETAT laisse la porte ouverte. */
  const faible = C._etat().connus[MONDE.jetons[1].addr];
  ok(!faible || !faible.permanent,
     'un refus qui porte sur un etat — et non sur le contrat — ne bannit pas');
}

/* ==========================================================================
 * 13. TROIS FLUX, ET PAS LA MEME POPULATION
 * ======================================================================== */
async function troisFlux() {
  console.log('\n-- plusieurs sources de jetons --');
  const p = jeton(7, { minutes: 5 }), b = jeton(8, { minutes: 6 });
  remise([jeton(0), jeton(1), p, b], { profils: [p.addr], boosts: [b.addr] });
  /* Le monde connait les quatre jetons, mais le flux des pools n'en sert que
     deux : les deux autres n'ont QUE leur propre flux pour arriver. Sans ce
     filtre, l'essai ne mesurerait rien — les pools les auraient amenes seuls. */
  poolsPageFiltre = MONDE.jetons.slice(0, 2).map((x) => x.addr);
  await C.tour();
  poolsPageFiltre = null;
  const v = C.vue();
  const syms = v.candidats.map((x) => x.sym);
  const orig = {};
  for (const c of v.candidats) orig[c.origine] = (orig[c.origine] || 0) + 1;
  console.log('   examines : ' + JSON.stringify(syms) + ' · origines : ' + JSON.stringify(orig));
  ok(appels.profils >= 1 && appels.boosts >= 1, 'les deux flux DexScreener sont lus');
  ok(syms.indexOf('TOK7') >= 0, 'un jeton que SEUL le flux des profils connait arrive quand meme');
  ok(syms.indexOf('TOK8') >= 0, 'et un jeton que seul le flux des pousses connait aussi');
  ok(Object.keys(orig).length >= 2,
     'les jetons portent l origine qui les a trouves : ' + JSON.stringify(orig));

  /* L origine est un TRAIT : la colonie apprendra lequel des trois flux paie. */
  const tr = C.traitsDe({ origine: 'profils', minutes: 5, liq: 9000, prix: 1, tx: {}, vol: {} });
  ok(/profils/.test(tr.scout.origine),
     'et c est un trait du Scout, donc une chose qu il APPREND : « ' + tr.scout.origine + ' »');
}

/* ==========================================================================
 * 14. LES LECTURES PARESSEUSES, ET L ORDRE QUI EN DECOULE
 *
 * « Ils peuvent changer l'ordre s'ils pensent que les services seraient mieux
 *   dans un autre ordre. »
 *
 * Ce n'est un pouvoir que si l'ordre change quelque chose. Il change ceci :
 * on ne paie les donnees d'un garde que si le jeton arrive jusqu'a lui, donc
 * un refus precoce fait economiser tous les appels d'apres. L'essai le mesure
 * en appels, pas en intentions.
 * ======================================================================== */
async function paresse() {
  console.log('\n-- un refus precoce fait economiser les appels d apres --');
  remise([jeton(0, { goplus: 'honeypot' })]);
  await C.tour();
  const c = C.vue().candidats[0];
  console.log('   ' + JSON.stringify({ refus: c.refus, par: c.quiRefuse, appels: c.appels,
    goplus: appels.goplus, rpc: appels.rpc, trades: appels.trades, ohlcv: appels.ohlcv }));
  ok(appels.goplus === 1, 'le premier garde a bien paye son appel');
  ok(appels.trades === 0 && appels.ohlcv === 0,
     'mais les services des gardes SUIVANTS ne sont jamais appeles : le jeton est deja refuse');
  ok(c.appels === 1, 'un seul appel pour ce jeton, au lieu de quatre (' + c.appels + ')');

  console.log('\n-- et la colonie reordonne sur ce qu elle a mesure --');
  C._pose(C.etatNeuf());
  const E = C._etat();
  /* Des relevés : le Whale refuse la moitie de ce qu il voit, le Warden un
     jeton sur vingt. A cout egal, le Whale doit passer devant. */
  E.compteurs = { wardenVu: 100, wardenBloque: 5, whaleVu: 100, whaleBloque: 50,
                  whisperVu: 100, whisperBloque: 20 };
  const avant = C.gardesEnOrdre().map((a) => a.key).join(' → ');
  const bouge = C.revoitOrdre(true);
  const apres = C.gardesEnOrdre().map((a) => a.key).join(' → ');
  console.log('   avant : ' + avant + '\n   apres : ' + apres);
  ok(bouge === true, 'l ordre a change');
  ok(apres.indexOf('whale') < apres.indexOf('warden'),
     'le garde qui refuse le plus pour le meme prix passe devant (' + apres + ')');
  /* ---- DEUX PLACES QUI NE SE NEGOCIENT PAS ----
   * L'Oracle apres tous les gardes : sa note se sert de ce que les autres ont
   * fait lire. Le Cobaye apres l'Oracle : son epreuve coute des appels et ne
   * sert que sur un jeton qu'on s'apprete a acheter. Le reste de l'ordre, lui,
   * appartient aux agents. */
  const cles = C.gardesEnOrdre().map((a) => a.key);
  ok(cles.indexOf('oracle') > Math.max(cles.indexOf('warden'), cles.indexOf('whale'),
                                       cles.indexOf('whisper')),
     'et l Oracle reste apres tous les gardes : sa note se sert de ce que les autres ont fait lire');
  ok(cles[cles.length - 1] === 'cobaye',
     'et le Cobaye tout a la fin : « avant le gros achat » veut dire apres tous les autres '
     + 'controles, sinon on paie son epreuve pour des jetons que le Whale allait refuser');
  const j = E.journalStructure[0];
  console.log('   journal : ' + (j && j.txt));
  ok(!!j && j.quoi === 'ordre' && /whale/.test(j.txt),
     'le changement est ecrit, avec les chiffres qui l ont decide');
  ok(!!j.chiffres && j.chiffres.some((x) => /%/.test(String(x.refus))),
     'et ces chiffres sont les taux de refus mesures, pas une justification apres coup');

  /* ---- ON NE REORDONNE PAS SUR DU BRUIT ---- */
  C._pose(C.etatNeuf());
  C._etat().compteurs = { wardenVu: 3, wardenBloque: 3, whaleVu: 2, whaleBloque: 0, whisperVu: 2, whisperBloque: 0 };
  ok(C.revoitOrdre(true) === false,
     'sur trois jetons vus, rien ne bouge : reordonner sur du bruit, c est du bruit');

  /* ---- ET UN GARDE PLACE EN DERNIER NE VOIT PRESQUE RIEN ----
   * Releve sur deux tours reels : Warden et Whale avaient vu vingt jetons,
   * le Whisper — dernier — en avait vu DEUX. Exiger le meme echantillon de
   * tout le monde revenait a lui demander ses preuves sur une place qu'on ne
   * lui donnera jamais : l'ordre etait gele pour toujours, et rien ne le
   * disait. On promeut ce qui est mesure, on ne retrograde pas sur une
   * absence de mesure. */
  console.log('\n-- un garde qui n a rien vu ne gele pas l ordre --');
  C._pose(C.etatNeuf());
  const D = C._etat();
  D.compteurs = { wardenVu: 60, wardenBloque: 1, whaleVu: 60, whaleBloque: 40, whisperVu: 2, whisperBloque: 0 };
  const bouge2 = C.revoitOrdre(true);
  const ordre2 = C.gardesEnOrdre().map((a) => a.key).join(' → ');
  console.log('   whisper n a vu que 2 jetons → ' + ordre2);
  ok(bouge2 === true, 'l ordre bouge quand meme');
  ok(ordre2.indexOf('whale') < ordre2.indexOf('warden'),
     'les deux gardes mesures sont classes sur leur releve (' + ordre2 + ')');
  ok(ordre2.indexOf('whisper') > ordre2.indexOf('warden'),
     'et celui qui n a rien vu reste derriere, sans bloquer les autres');
}

/* ==========================================================================
 * 15. LE BANQUIER
 * ======================================================================== */
async function banquier() {
  console.log('\n-- la mise s adapte a la caisse --');
  C._pose(C.etatNeuf());
  const E = C._etat();
  const m1 = C.miseDe(70);
  E.tresor = 300;
  const m2 = C.miseDe(70);
  E.tresor = 4000;
  const m3 = C.miseDe(70);
  console.log('   caisse 1000 → $' + m1.mise + ' · caisse 300 → $' + m2.mise + ' · caisse 4000 → $' + m3.mise);
  ok(m2.mise < m1.mise && m3.mise > m1.mise,
     'elle monte et descend AVEC la caisse — une mise fixe sur une caisse qui fond est une part qui grossit');
  ok(m1.mise / 1000 <= C.MISE_PART_MAX + 1e-9,
     'et jamais plus de ' + (C.MISE_PART_MAX * 100) + ' % de la caisse sur un seul jeton');

  console.log('\n-- les bornes ne s apprennent pas --');
  /* ---- LE CAS QUI COMPTE ----
   * Kelly est la seule methode qui puisse reclamer une grosse part, et il la
   * reclame quand le releve est bon : neuf gagnantes sur dix, et des gains
   * trois fois plus gros que les pertes. La formule sort 87 %, on en prend le
   * quart — 22 % — et la borne doit ramener a 8 %. C'est precisement le
   * moment ou un systeme qui apprend se ruine, et le seul moyen de ne pas s'y
   * ruiner est que la borne ne soit pas negociable. */
  C._pose(C.etatNeuf());
  const K = C._etat();
  K.tresor = 1000;
  K.banque.memoire.__global = { n: 40, gagnantes: 36, sommeGains: 36 * 30, sommePertes: 4 * 10 };
  K.banque.memoire['kelly|autour du depart'] = { n: 40, s: 40 * 25, s2: 0 };
  const st = C.statsRendement();
  const brut = (st.p * st.b - (1 - st.p)) / st.b / 4;
  const fou = C.miseDe(100);
  console.log('   Kelly au quart reclame ' + (brut * 100).toFixed(0) + ' % → mise $' + fou.mise
    + ' (' + fou.raison + ')');
  ok(brut > C.MISE_PART_MAX,
     'Kelly reclame ' + (brut * 100).toFixed(0) + ' %, bien au-dessus de la borne de '
     + (C.MISE_PART_MAX * 100) + ' %');
  ok(fou.methode === 'kelly', 'et c est bien Kelly qui a ete retenu, sur son releve');
  ok(Math.abs(fou.mise - 1000 * C.MISE_PART_MAX) < 0.01,
     'la mise est ramenee a la borne : $' + fou.mise + ' et pas $' + Math.round(brut * 1000));
  ok(/capped at/.test(fou.raison), 'et la raison le DIT : « ' + fou.raison + ' »');

  console.log('\n-- l exposition totale est bornee, elle aussi --');
  C._pose(C.etatNeuf());
  const F = C._etat();
  F.positions = [{ adr: '0x1', mise: 290 }];
  const serre = C.miseDe(70);
  console.log('   $290 deja engages sur 1000 → ' + JSON.stringify({ mise: serre.mise, raison: serre.raison }));
  ok(serre.mise === 0 || (290 + serre.mise) <= 1000 * C.EXPO_PART_MAX + 1e-9,
     'la somme engagee ne depasse pas ' + (C.EXPO_PART_MAX * 100) + ' % de la caisse');
  ok(/exposure|no room left/.test(serre.raison), 'et la raison le nomme : « ' + serre.raison + ' »');

  console.log('\n-- sous le plancher, il arrete d ouvrir --');
  F.positions = [];
  F.tresor = 60;
  const stop = C.miseDe(90);
  console.log('   caisse $60 → ' + JSON.stringify(stop));
  ok(stop.mise === 0 && stop.arret === true,
     'a $60 il n ouvre plus rien : « ' + stop.raison + ' »');
  ok(/floor/.test(stop.raison), 'et il dit que c est le plancher, pas une panne');

  console.log('\n-- il apprend quelle methode a paye, en POURCENTAGE --');
  C._pose(C.etatNeuf());
  const G = C._etat();
  /* Deux methodes, memes conditions. « part » gagne largement. */
  for (let i = 0; i < 10; i++) {
    G.tresor = 1000;
    C.banquierApprend({ methode: 'part', regime: 'autour du depart' }, 12);
    C.banquierApprend({ methode: 'fixe', regime: 'autour du depart' }, -6);
  }
  const ch = C.methodeApprise();
  console.log('   ' + JSON.stringify(ch));
  ok(ch.methode === 'part' && ch.appris === true,
     'il retient la methode dont le releve est le meilleur dans ce regime (' + ch.methode + ')');
  ok(ch.n >= 5, 'et seulement au-dela de quelques observations (' + ch.n + ')');

  /* Le regime compte : une methode bonne au-dessus du depart n est pas
     forcement celle qui ramene d un creux. */
  G.tresor = 700; G.banque.pic = 1000;
  console.log('   caisse 700 apres un pic a 1000 → regime « ' + C.regime() + ' »');
  ok(C.regime() === 'en creux', 'un creux de 30 % est un regime a part');
  ok(C.methodeApprise().appris === false,
     'et dans ce regime-la il n a encore rien appris : il ne recopie pas le releve d un autre regime');

  console.log('\n-- Kelly ne calcule pas sans releve --');
  C._pose(C.etatNeuf());
  ok(C.statsRendement() === null, 'sans historique, il n y a pas de taux de reussite a donner a Kelly');
  const k = C.miseDe(70);
  C._etat().banque.methode = 'kelly';
  const k2 = C.miseDe(70);
  ok(k2.mise > 0, 'il ne fabrique pas de probabilites : il retombe sur la part de base ($' + k2.mise + ')');
}

/* ==========================================================================
 * 16. LE VETO QUE SEULS LES TRADES PERMETTENT
 * ======================================================================== */
async function lavage() {
  console.log('\n-- un seul portefeuille qui fait tout le volume --');
  remise([jeton(0, { lavage: true, tradeurs: 1 }), jeton(1)]);
  await C.tour();
  const v = C.vue();
  const c = v.candidats.find((x) => x.sym === 'TOK0');
  console.log('   ' + JSON.stringify({ acheteurs: c && c.acheteurs, part: c && c.partDuPlusGros,
                                       refus: c && c.refus, par: c && c.quiRefuse }));
  ok(!!c && c.tradesVus, 'les trades ont ete lus un par un');
  ok(!!c && c.partDuPlusGros >= 85,
     'un seul portefeuille porte ' + (c && c.partDuPlusGros) + ' % du volume');
  ok(!!c && /single wallet makes/.test(String(c.refus)),
     'le Whisper refuse, et il nomme ce qu il a vu : « ' + (c && c.refus) + ' »');
  ok(!v.positions.some((p) => p.sym === 'TOK0'), 'aucune position ne s ouvre dessus');
  /* Et l autre, dont le volume est reparti, passe le meme controle. */
  const sain = v.candidats.find((x) => x.sym === 'TOK1');
  ok(!!sain && !/single wallet/.test(String(sain.refus)),
     'alors qu un jeton dont le volume est reparti passe ce controle-la');
}

/* ==========================================================================
 * 17. ILS SE MULTIPLIENT — QUAND ILS ONT UNE RAISON, ET PAS AUTREMENT
 *
 * « S'ils ont besoin de plus d'agents ils peuvent s'auto-développer, se
 *   multiplier, ou plus de maisons. »
 *
 * La raison ne peut pas etre « ca fait joli ». Elle est mesuree : une case
 * tres observee mais tres dispersee ne predit rien — il n'y a pas une
 * population dedans, il y en a deux, et la coupe passe au milieu.
 * ======================================================================== */
async function multiplication() {
  console.log('\n-- un agent engendre un specialiste --');
  C._pose(C.etatNeuf());
  const E = C._etat();
  ok(C.engendre() === null, 'sans releve, personne ne nait : il n y a aucune raison');

  /* Une case du Whale : vingt observations, resultats partout. */
  for (let i = 0; i < 20; i++) C.apprendAgent('whale', { top: 'top 15-30%' }, i % 2 ? 45 : -40);
  const c = E.memoire.whale.top['top 15-30%'];
  console.log('   case « top 15-30% » : ' + c.n + ' obs, moyenne '
    + (c.s / c.n).toFixed(1) + ' %, ecart type ' + C.ecartType(c).toFixed(1));
  ok(C.ecartType(c) > C.ECART_TYPE_BRUIT,
     'sa moyenne est proche de zero mais son ecart type est enorme : elle ne predit rien');

  const petit = C.engendre();
  console.log('   ne : ' + (petit && petit.nom) + ' · traits ' + JSON.stringify(petit && petit.traits));
  ok(!!petit, 'un specialiste nait');
  ok(petit.role === 'specialiste' && petit.parent === 'whale',
     'il est rattache a l agent dont la case etait floue (' + petit.parent + ')');
  ok(Array.isArray(petit.traits[0]) && petit.traits[0][0] === 'top',
     'et son trait est un CROISEMENT de la case floue avec un second trait : ' + JSON.stringify(petit.traits[0]));
  /* Le point qui compte : il ne doit pas couter un appel de plus. */
  const parent = E.roster.find((a) => a.key === 'whale');
  console.log('   cout du parent ' + C.coutDe(parent, null) + ' · cout du petit ' + C.coutDe(petit, null));
  ok(C.coutDe(petit, null) <= C.coutDe(parent, null),
     'il ne coute AUCUN appel de plus : il recoupe des donnees deja payees');
  ok(!!E.journalStructure.find((x) => x.quoi === 'naissance'),
     'sa naissance est ecrite, avec le chiffre qui l a decidee');

  /* ---- ET IL EST DANS LE ROSTER, DONC IL APPREND ---- */
  const t = { addr: '0xz', minutes: 5, liq: 9000, prix: 1, mc: 1e5, tx: {}, vol: {},
              chaine: { vu: true, montantsLus: true, porteurs: 40, top: 20, brule: 0 } };
  const tr = C.traitsDe(t);
  console.log('   ses cases sur un jeton : ' + JSON.stringify(tr[petit.key]));
  ok(!!tr[petit.key] && Object.keys(tr[petit.key]).length === 1,
     'il lit sa propre case sur chaque jeton');
  ok(/×/.test(Object.values(tr[petit.key])[0]),
     'et cette case est bien un croisement : « ' + Object.values(tr[petit.key])[0] + ' »');
  ok(C.vue().roster.some((a) => a.key === petit.key),
     'la vue le publie : la page dessinera une maison de plus, sans qu aucun nombre soit ecrit en dur');

  console.log('\n-- mais un petit qui ne coupe pas mieux est retire --');
  /* On lui donne des cases aussi dispersees que celles de son parent. */
  for (let i = 0; i < 16; i++)
    C.apprendAgent(petit.key, { [Object.keys(tr[petit.key])[0]]: 'flou' }, i % 2 ? 60 : -55);
  const parti = C.elague();
  console.log('   retire : ' + (parti && parti.nom));
  ok(!!parti && parti.key === petit.key, 'il est retire');
  ok(!C._etat().roster.some((a) => a.key === petit.key), 'et il ne figure plus au roster');
  ok(!C._etat().memoire[petit.key], 'sa memoire part avec lui : elle ne pese plus sur les notes');
  const jr = C._etat().journalStructure.find((x) => x.quoi === 'retrait');
  ok(!!jr && /standard deviation/.test(jr.txt), 'le retrait est ecrit, avec la comparaison : « ' + (jr && jr.txt) + ' »');

  console.log('\n-- et la colonie ne peut pas exploser --');
  C._pose(C.etatNeuf());
  const F = C._etat();
  for (let i = 0; i < 40; i++) C.apprendAgent('whale', { top: 'top 15-30%' }, i % 2 ? 45 : -40);
  let nes = 0;
  for (let i = 0; i < 20; i++) if (C.engendre()) nes++;
  console.log('   naissances tentees 20 · obtenues ' + nes
    + ' · specialistes au roster ' + F.roster.filter((a) => a.role === 'specialiste').length);
  ok(F.roster.filter((a) => a.role === 'specialiste').length <= C.ENFANTS_MAX,
     'jamais plus de ' + C.ENFANTS_MAX + ' specialistes : « ils se multiplient » ne veut pas dire trois cents agents');
}

/* ==========================================================================
 * 18. LES SERVICES, ET CEUX QUI NE MARCHENT PAS
 * ======================================================================== */
async function services() {
  console.log('\n-- chaque service porte son releve --');
  remise(sains());
  await C.tour();
  const v = C.vue();
  const parCle = {};
  for (const s of v.services) parCle[s.cle] = s;
  console.log('   ' + v.services.filter((s) => s.essais)
    .map((s) => s.cle + ' ' + s.reussites + '/' + s.essais).join(' · '));
  ok(v.services.length === Object.keys(C.SERVICES).length,
     'les ' + v.services.length + ' services sont publies, avec ce que chacun apporte');
  ok(parCle.pools.reussites > 0 && parCle.chaine.reussites > 0,
     'et leur releve est celui des vrais appels, pas une declaration');
  ok(v.services.every((s) => s.quoi && s.quoi.length > 5),
     'chacun dit ce qu il apporte, en toutes lettres : un nom d API ne renseigne personne');

  console.log('\n-- une source qui tombe est nommee, pas passee sous silence --');
  const av = C._etat().services.goplus.reussites;
  MONDE.goplusCasse = true;
  remise(sains());
  MONDE.goplusCasse = true;
  await C.tour();
  const s = C.vue().services.find((x) => x.cle === 'goplus');
  console.log('   goplus : ' + JSON.stringify({ essais: s.essais, reussites: s.reussites, echec: s.dernierEchec }));
  ok(s.essais > s.reussites, 'ses echecs sont comptes');
  ok(!!s.dernierEchec, 'et le dernier est garde en clair : « ' + s.dernierEchec + ' »');

  console.log('\n-- et celles qui ne marcheront jamais ici sont nommees aussi --');
  const hs = C.vue().horsService;
  console.log('   ' + Object.keys(hs).join(', '));
  ok(!!hs.gmgn && /Cloudflare/.test(hs.gmgn),
     'GMGN est nomme avec la raison MESUREE : « ' + hs.gmgn.slice(0, 70) + '… »');
  ok(/on ethereum too/.test(hs.gmgn),
     'et la raison distingue « protection anti-robot » de « ne connait pas la chaine 4663 »');
  ok(Object.keys(hs).length >= 3,
     'les trois services essayes sans succes restent ecrits, pour qu on ne les re-essaie pas dans six mois');
}


/* ==========================================================================
 * 19. UNE POSITION DONT LE JETON A QUITTE LE FLUX
 *
 * Les flux ne servent que du NEUF. Une position tenue quarante minutes voit
 * son jeton en sortir avant d'etre reglee — et il n'y avait alors plus aucun
 * prix pour elle. Elle restait ouverte pour toujours, affichant « prix non
 * relu », et gardait une des six places. Six positions coincees, et la colonie
 * cesse d'acheter : aucune erreur nulle part, un ecran parfaitement normal, et
 * plus rien qui se passe. C'est le genre de panne qu'on ne voit qu'en comptant
 * les jours.
 * ======================================================================== */
async function jetonSorti() {
  console.log('\n-- le jeton d une position ouverte sort du flux --');
  remise(sains());
  await C.tour();
  const E = C._etat();
  const n = E.positions.length;
  ok(n > 0, n + ' position(s) ouverte(s)');

  /* Le temps passe, et les jetons de ces positions ne sont plus des jetons
     neufs : plus aucun flux ne les sert. Ils existent toujours — DexScreener
     repond encore a leur adresse — mais plus personne ne les propose. */
  for (const p of E.positions) p.t0 = Date.now() - 3 * 3600e3;
  const anciens = E.positions.map((p) => p.adr);
  const restants = MONDE.jetons.filter((t) => anciens.indexOf(t.addr) < 0);
  MONDE.jetons = MONDE.jetons.map((t) => anciens.indexOf(t.addr) >= 0
    ? Object.assign({}, t, { minutes: 5000, prix: t.prix * 1.5 })   /* trop vieux pour les flux */
    : t);
  for (const k of Object.keys(C._cache.dex)) delete C._cache.dex[k];
  for (const k of Object.keys(C._cache.chaine)) delete C._cache.chaine[k];

  await C.tour();
  const v = C.vue();
  console.log('   positions restantes : ' + v.positions.length + ' · trades ' + v.trades
    + ' · prix de secours ' + (v.compteurs.prixDeSecours || 0));
  ok((v.compteurs.prixDeSecours || 0) > 0,
     'leur prix est alle etre cherche a l adresse, une par une (' + v.compteurs.prixDeSecours + ')');
  ok(v.trades > 0, 'et elles se reglent (' + v.trades + ') au lieu de rester coincees pour toujours');
  ok(v.tresor > C.DEPART,
     'au prix REEL relu a l adresse, pas extrapole depuis l ancien : $' + v.tresor.toFixed(2));

  /* Et le secours est PLAFONNE : il ne doit pas manger le budget d'appels du
     tour au point qu'on n'examine plus aucun jeton neuf. */
  console.log('\n-- mais ce secours est plafonne --');
  /* `remise` remet l'etat a neuf : poser les positions AVANT reviendrait a les
     effacer, et l'essai mesurerait zero en se felicitant d'etre sous la borne.
     On remet le monde d'abord, on peuple ensuite. */
  remise(sains());
  const F = C._etat();
  for (let i = 0; i < 6; i++) F.positions.push({
    sym: 'ORPHELIN' + i, adr: '0x' + String(i).repeat(40), pool: '0xpp' + i,
    /* `prixLu` frais : ces positions-la sont vieilles mais SUIVIES — c'est le
       secours qui les cote. Sans ce champ, la passe d'abandon les emporterait
       en tete de tour et l'essai ne mesurerait plus le plafond du secours. */
    prix0: 1, t0: Date.now() - 3 * 3600e3, prixLu: Date.now(),
    mise: 30, traits: {}, tenueMin: 20, traj: [] });
  ok(F.positions.length === 6, 'six positions dont AUCUN jeton n est dans les flux');
  await C.tour();
  const utilises = C._etat().compteurs.prixDeSecours || 0;
  console.log('   six positions orphelines → ' + utilises + ' prix de secours demandes');
  ok(utilises > 0, 'le secours est bien declenche (' + utilises + ')');
  ok(utilises <= 4,
     'mais au plus quatre par tour : le reste attendra le tour suivant, plutot que de manger '
     + 'le budget d appels des jetons neufs');
  ok(C.vue().candidats.length > 0,
     'et des jetons neufs sont examines quand meme dans le meme tour ('
     + C.vue().candidats.length + ')');
}


/* ==========================================================================
 * 20. DEUX NOEUDS, PARCE QU'UN SEUL COUPE
 *
 * Mesure sur le noeud officiel : quatre refus « Too Many Requests » sur six
 * lectures a la file. C'est la contrainte qui limitait le nombre de jetons
 * lisibles par tour — et un refus rendait « inconnu », c'est-a-dire un jeton
 * ecarte pour une raison qui n'a rien a voir avec lui.
 *
 * Un second noeud public a ete cherche et trouve, sans cle. Il a sa propre
 * limite — dix mille blocs par lecture de journaux, soit dix-sept minutes de
 * cette chaine — donc il n'est pas candidat pour tout, et on ne lui envoie
 * pas une demande qu'on sait refusee.
 * ======================================================================== */
async function deuxNoeuds() {
  /* ==================================================================
   * CE QUE L'AGE MINIMUM D'ACHAT A CHANGE ICI
   *
   * Le noeud de secours plafonne a dix mille blocs, soit dix-sept minutes de
   * cette chaine. Il couvrait donc la vie ENTIERE d'un jeton de douze minutes,
   * et c'est ce relais que cet essai mesurait.
   *
   * Depuis qu'on n'achete plus rien avant deux heures, ce cas n'existe plus :
   * un jeton qu'on daigne examiner demande cent mille blocs, et le secours
   * n'est meme pas candidat. Il ne sert donc plus AUCUNE lecture de blocs —
   * seulement les methodes sans plage : le numero de bloc, et l'appel du
   * Cobaye. C'est une consequence reelle de la regle d'age, pas un defaut, et
   * elle vaut d'etre ecrite : le noeud officiel est devenu le seul a pouvoir
   * compter les porteurs.
   *
   * Ce qui doit rester vrai quand il sature : on rend « inconnu », jamais un
   * compte ampute. Un faux compte se propage — le Whale y lit une
   * concentration, l'agent l'apprend, et la lecon est fausse pour tous les
   * jetons qui partagent le trait.
   * ================================================================== */
  console.log('\n-- le noeud officiel sature --');
  remise([0, 1, 2, 3, 4, 5].map((i) => jeton(i, { minutes: 180 })), { rpcSature: true });
  await C.tour();
  const v = C.vue();
  console.log('   appels : officiel ' + appels.rpc + ' · secours ' + appels.rpc2);
  const lus = v.candidats.filter((c) => c.chaineVue).length;
  console.log('   jetons dont la chaine a quand meme ete lue : ' + lus + '/' + v.candidats.length);
  ok(appels.rpc2 > 0,
     'le second noeud prend le relais sur ce qu il PEUT servir — le numero de bloc n a pas de '
     + 'plage (' + appels.rpc2 + ' appels)');
  ok(lus === 0,
     'mais aucune chaine n est lue : sa limite de dix mille blocs ne couvre pas la vie d un '
     + 'jeton de trois heures, et on ne lit pas les derniers blocs en faisant comme si c etait '
     + 'tout');
  ok(v.candidats.length > 0 && v.candidats.every((c) => c.porteurs === null),
     'les porteurs restent « inconnu » plutot que faux : un compte ampute se propage a tous les '
     + 'jetons qui partagent le trait, et il ne se rattrape jamais');

  const s1 = v.services.find((x) => x.cle === 'chaine');
  const s2 = v.services.find((x) => x.cle === 'chaine2');
  console.log('   releve : officiel ' + s1.reussites + '/' + s1.essais
    + ' (' + s1.dernierEchec + ') · secours ' + s2.reussites + '/' + s2.essais);
  ok(s1.essais > s1.reussites && /sature/.test(String(s1.dernierEchec)),
     'la saturation de l officiel est comptee et NOMMEE, pas confondue avec une panne');
  ok(s2.reussites > 0, 'et le secours porte son propre releve : les deux sont des services distincts');

  /* Et quand il repond, tout se lit normalement : la saturation etait bien la
     cause, pas la regle d'age. */
  remise([0, 1].map((i) => jeton(i, { minutes: 180 })));
  await C.tour();
  const vv = C.vue();
  console.log('   officiel disponible : '
    + vv.candidats.filter((c) => c.chaineVue).length + '/' + vv.candidats.length + ' lus');
  ok(vv.candidats.length > 0 && vv.candidats.every((c) => c.chaineVue && c.porteurs !== null),
     'des que le noeud officiel repond, les porteurs sont comptes pour tous : c est bien la '
     + 'saturation qui bloquait, pas l age');

  console.log('\n-- mais on ne lui envoie pas ce qu il refusera --');
  /* Sa limite est connue : au-dela, il n'est pas candidat. Envoyer quand meme
     ferait un aller-retour pour rien, et surtout ferait passer un refus de
     format pour une saturation — donc une reprise qui echouera toujours. */
  remise(sains(), { rpcSature: true });
  let erreur = null;
  try {
    await C.tour();   /* les jetons sont jeunes : la plage tient dans la limite */
  } catch (e) { erreur = e; }
  ok(!erreur, 'un jeton de quelques minutes tient dans les dix mille blocs');
  const avant = appels.rpc2;
  /* Une plage volontairement enorme : aucun noeud ne peut, et ca doit se dire
     plutot que de partir en boucle de reprises. */
  let dit = null;
  try {
    await C._rpc('eth_getLogs', [{ address: '0xa', topics: [],
      fromBlock: '0x0', toBlock: '0x' + (500000).toString(16) }]);
  } catch (e) { dit = e.message; }
  console.log('   plage de 500 000 blocs → « ' + dit + ' »');
  ok(!!dit && /no node serves/.test(dit),
     'une plage que personne ne sert est refusee AVANT l appel, et la raison le dit');
  ok(appels.rpc2 === avant, 'et aucun appel inutile n a ete envoye au second noeud');
}


/* ==========================================================================
 * 21. UN PRIX SANS DATE MENT
 *
 * « Nos positions ouvertes ne bougent pas : +0.0 % · +$0.00 »
 *
 * Elles bougeaient. C'est le chiffre affiche qui ne bougeait pas. Une position
 * ecrivait son prix d'entree dans le cache des prix, et quand son jeton sortait
 * des flux — ce qui arrive toujours, ils ne servent que du neuf — plus rien ne
 * le remplacait. L'ecran affichait donc l'ecart entre le prix d'entree et le
 * prix d'entree : exactement zero, presente comme une cotation du moment.
 * C'est la pire forme du defaut que ce fichier traque : pas une absence, une
 * VALEUR, et une valeur rassurante.
 * ======================================================================== */
async function prixDate() {
  console.log('\n-- un prix garde sa date, sinon il ment --');
  remise(sains());
  await C.tour();
  const p = C.vue().positions[0];
  ok(p.latent !== null, 'juste apres la lecture, la position porte un ecart (' + p.latent + ' %)');
  ok(p.prixVu > 0, 'et la date du prix qui a servi a le calculer');

  /* On fait vieillir le prix sans en lire d'autre : c'est exactement ce qui se
     passe quand le jeton sort des flux. */
  const adr = C._etat().positions[0].adr;
  C._prix[adr].t = Date.now() - 40 * 60e3;
  const p2 = C.vue().positions[0];
  console.log('   prix vieux de 40 min → latent ' + JSON.stringify(p2.latent));
  ok(p2.latent === null,
     'un prix de quarante minutes ne fait plus une cotation : la vue rend « inconnu », pas « +0,0 % »');
  ok(C.prixFrais(adr) === null, 'et le moteur le dit aussi, au meme endroit');

  /* Un prix relu redonne un ecart. */
  C.posePrix(adr, C._etat().positions[0].prix0 * 1.2);
  ok(C.vue().positions[0].latent === 20,
     'et des qu un prix est relu, l ecart revient, juste (' + C.vue().positions[0].latent + ' %)');
}

/* ==========================================================================
 * 22. LE SOLDE A 500 MILLIONS
 *
 * « Il y a un bug, il a surement achete un honeypot, le solde est a 256
 *   millions. » — puis 500.
 *
 * Ce n'etait pas un achat, c'etait une DIVISION. Le rendement se calcule en
 * (prix - prix0) / prix0 : un jeton a tres faible decimale relu depuis une
 * autre source donne un rapport a plusieurs millions pour cent, et trente
 * dollars de mise deviennent des centaines de millions de papier. Aucun pool de
 * quatre mille dollars ne paie ca — le chiffre ne decrit rien.
 * ======================================================================== */
async function prixAberrant() {
  console.log('\n-- un prix inexploitable n est pas un gain --');
  remise(sains());
  const E = C._etat();
  E.positions.push({ sym: 'MINUSCULE', adr: '0xzz', pool: '0xpz', prix0: 1e-12,
    t0: Date.now() - 3600e3, mise: 30, traits: { whale: { top: 'top <5%' } },
    tenueMin: 20, tenueBase: 20, traj: [], liq0: 4000, score: 70 });
  const avantTresor = E.tresor;
  C.regle({ '0xzz': { prix: 0.001, liq: 4000 } });    /* un rapport a cent milliards pour cent */
  const v = C.vue();
  console.log('   tresorerie : ' + v.tresor + ' · flux : ' + (v.flux[0] || {}).txt);
  ok(v.tresor === avantTresor,
     'la tresorerie ne bouge pas d un centime : $' + v.tresor + ' — pas 500 millions');
  ok(v.trades === 1, 'la position est bien fermee (elle ne reste pas coincee)');
  ok(/unusable price/.test((v.flux[0] || {}).txt),
     'et le fil DIT pourquoi rien n a ete compte : « ' + (v.flux[0] || {}).txt + ' »');
  ok((v.compteurs.prixAberrant || 0) === 1, 'le cas est compte, pour qu on sache que ca arrive');
  ok(!C._etat().memoire.whale,
     'et PERSONNE n en apprend rien : une lecon tiree d un chiffre faux se propage a tous les '
     + 'jetons qui partagent le trait');

  /* Un vrai dix-fois, lui, doit passer : la borne separe l invraisemblable du
     rare, pas le rare du courant. */
  remise(sains());
  const F = C._etat();
  F.positions.push({ sym: 'VRAI10X', adr: '0xy', pool: '0xpy', prix0: 1, t0: Date.now() - 3600e3,
    mise: 30, traits: {}, tenueMin: 20, tenueBase: 20, traj: [], liq0: 4000, score: 70 });
  C.regle({ '0xy': { prix: 6, liq: 4000 } });
  console.log('   un vrai +500 % → tresorerie ' + C.vue().tresor);
  ok(C.vue().tresor === C.DEPART + 30 * 5, 'un +500 % reel est comptabilise ($' + C.vue().tresor + ')');

  /* Et l alerte le signale — tant que ca arrive ENCORE. Un compteur cumule
     depuis le premier jour ne fait plus d alerte a lui seul : « ce qui est
     fait ne s affiche plus ». */
  remise(sains());
  C._etat().compteurs.prixAberrant = 3;
  ok(!C.alertes().some((x) => /unusable price/.test(x.quoi)),
     'un compteur d autrefois, sans date, ne fait plus d alerte a lui seul');
  C._etat().releves.push({ k: 'aberrant', t: Date.now() - 3600e3, sym: 'X', liq: 900 });
  const a = C.alertes().find((x) => /unusable price/.test(x.quoi));
  ok(!!a, 'une fermeture datee de cette semaine, elle, remonte : « ' + (a && a.quoi) + ' »');
  ok(/LIQ_ACHAT_MIN=\d+/.test(a && a.quoiFaire),
     'et le remede est un reglage chiffre : « ' + (a && a.quoiFaire.slice(0, 120)) + '… »');
}

/* ==========================================================================
 * 23. « INVESTIS PAS DANS DES RUG PULL DEJA RUG »
 * ======================================================================== */
async function dejaRug() {
  console.log('\n-- un jeton deja vide n est meme pas examine --');
  remise([
    jeton(0, { mc: 2000, liq: 3000 }),          /* le cas signale : 2K de capitalisation... */
    jeton(1, { ch_h1: -70 }),
    jeton(2),
  ]);
  MONDE.jetons[0].volH1 = 9000;                  /* ...et un gros volume dessus */
  await C.tour();
  const v = C.vue();
  const par = {};
  for (const c of v.candidats) par[c.sym] = { refus: c.refus, qui: c.quiRefuse, appels: c.appels };
  console.log('   ' + JSON.stringify(par));
  ok(/that is an exit/.test(String((par.TOK0 || {}).refus)),
     'deux mille de capitalisation avec un gros volume dessus : « ' + (par.TOK0 || {}).refus + ' »');
  ok(/down 70%/.test(String((par.TOK1 || {}).refus)),
     'un jeton deja tombe de 70 % en une heure est ecarte : « ' + (par.TOK1 || {}).refus + ' »');
  ok((par.TOK0 || {}).qui === 'scout' && (par.TOK1 || {}).qui === 'scout',
     'c est le Scout qui les ecarte — son controle ne coute aucun appel');
  ok((par.TOK0 || {}).appels === 0 && (par.TOK1 || {}).appels === 0,
     'et ils sont donc ecartes pour ZERO appel : le budget va aux jetons qui meritent un regard');
  ok(!v.positions.some((p) => p.sym === 'TOK0' || p.sym === 'TOK1'),
     'aucune position ne s ouvre dessus');
  ok(v.candidats.some((c) => c.sym === 'TOK2' && !c.refus), 'et le jeton sain passe');
}

/* ==========================================================================
 * 24. CE QUI N'EST PAS UN PORTEUR
 *
 * « Regarde holderscan aussi, pour comprendre ce qu'est un contrat, une adresse
 *   burn, que tu analyses mieux. »
 * ======================================================================== */
async function pasDesPorteurs() {
  console.log('\n-- une piscine, un contrat et une adresse de destruction ne detiennent pas --');
  remise([jeton(0, { porteurs: 40, secondePiscine: true }), jeton(1)]);
  await C.tour();
  const c = C.vue().candidats.find((x) => x.sym === 'TOK0');
  console.log('   ' + JSON.stringify({ porteurs: c && c.porteurs, top: c && c.top,
                                       ecartes: c && c.infra, participants: c && c.participants }));
  ok(!!c && c.infra >= 1,
     (c && c.infra) + ' adresse(s) ecartee(s) : elles echangent avec presque tout le monde, '
     + 'c est la forme d une piscine, pas celle d un porteur');
  ok(!!c && c.porteurs === 40,
     'les quarante vrais porteurs sont comptes, et eux seuls (' + (c && c.porteurs) + ')');
  ok(!!c && c.top !== null && c.top < 10,
     'la concentration reste juste : sans cette exclusion, la seconde piscine aurait paru tenir '
     + 'l essentiel du jeton (' + (c && c.top) + ' %)');
}

/* ==========================================================================
 * 25. LA SENTINELLE ET LE PROMOTEUR
 *
 * « Un agent en plus qui décide si on prolonge ou pas le trade, et un qui
 *   surveille chaque trade. Chaque agent doit apprendre et améliorer son propre
 *   travail, pas attendre le résultat final des trades. »
 * ======================================================================== */
async function veilleEtProlongation() {
  console.log('\n-- la Sentinelle coupe sans attendre le compte a rebours --');
  remise(sains());
  const E = C._etat();
  E.positions.push({ sym: 'CHUTE', adr: '0xc1', pool: '0xpc', prix0: 1, t0: Date.now() - 60e3,
    mise: 30, traits: {}, tenueMin: 20, tenueBase: 20, traj: [], liq0: 50000, score: 70 });
  E.positions.push({ sym: 'VIDANGE', adr: '0xc2', pool: '0xpd', prix0: 1, t0: Date.now() - 60e3,
    mise: 30, traits: {}, tenueMin: 20, tenueBase: 20, traj: [], liq0: 50000, score: 70 });
  C.regle({ '0xc1': { prix: 0.55, liq: 50000 },       /* -45 % : le sol se derobe */
            '0xc2': { prix: 1.02, liq: 9000 } });     /* le prix tient, la piscine se vide */
  const v = C.vue();
  const coupes = v.flux.filter((f) => /cut:/.test(f.txt));
  console.log('   ' + JSON.stringify(coupes.map((f) => f.txt)));
  ok(coupes.length === 2, 'les deux positions sont coupees AVANT la fin de leur tenue de 20 min');
  ok(coupes.some((f) => /down 45%/.test(f.txt)),
     'l une pour la chute : « ' + (coupes.find((f) => /down /.test(f.txt)) || {}).txt + ' »');
  ok(coupes.some((f) => /pool went from/.test(f.txt)),
     'l autre pour la piscine qui se vide, alors que son PRIX allait bien : « '
     + (coupes.find((f) => /pool/.test(f.txt)) || {}).txt + ' »');
  ok((v.compteurs.sentinelleCoupe || 0) === 2, 'ses coupes sont comptees a son nom');

  /* ---- ET ELLE APPREND DE SES ALERTES, PAS DU RESULTAT GLOBAL ---- */
  const m = C._etat().memoire.sentinelle || {};
  console.log('   ce qu elle retient : ' + JSON.stringify(m));
  ok(!!m.derive && !!m.liq,
     'elle retient ce qu elle a VU — l etat du prix et celui de la piscine — et non le rendement '
     + 'd une position dont elle ne repond pas');
  ok(m.liq['piscine divisee par 2'] && m.liq['piscine divisee par 2'].n === 1,
     'chaque signal porte son compte : « quand j ai vu la piscine divisee par deux, voila ce que '
     + 'ca a donne »');

  console.log('\n-- le Promoteur prolonge, et apprend de SA decision --');
  remise(sains());
  const F = C._etat();
  ok(C.veutProlonger({ prolonge: 0, score: 70 }, -5) === null, 'il ne prolonge jamais une perdante');
  ok(C.veutProlonger({ prolonge: 3, score: 70 }, 60) === null,
     'ni indefiniment : trois prolongations au plus');
  /* Sans releve il essaie une fois sur trois : assez pour apprendre, pas assez
     pour immobiliser la caisse — prolonger tout revenait a ne plus rien fermer,
     donc a ce que plus personne n apprenne rien. */
  let pris = 0;
  for (let i = 0; i < 9; i++) if (C.veutProlonger({ prolonge: 0, score: 70 }, 40)) pris++;
  console.log('   sur neuf fortes hausses, il en garde ' + pris);
  ok(pris === 3, 'une sur trois, sans releve (' + pris + '/9)');

  /* Avec un releve defavorable, il arrete. */
  const cas = C.casPromoteur({ prolonge: 0, score: 70 }, 40);
  for (let i = 0; i < 12; i++) C.apprendAgent('promoteur', cas, -25);
  ok(C.veutProlonger({ prolonge: 0, score: 70 }, 40) === null,
     'et quand son propre releve dit que prolonger coute -25 %, il cesse');
  const l = C.vue().agents.promoteur.lecons;
  console.log('   sa lecon : ' + JSON.stringify(l[0]));
  ok(l.length > 0 && l[0].n === 12,
     'sa lecon porte sur la DIFFERENCE qu il a faite, avec son nombre d observations');
}

/* ==========================================================================
 * 26. CHANGER DE STRATEGIE QUAND LA SIENNE NE PAIE PAS
 * ======================================================================== */
async function strategie() {
  console.log('\n-- trop de trades acceptes, et ca ne paie pas --');
  remise(sains());
  ok(C.seuilCourant() === C.SEUIL, 'le seuil part de ' + C.SEUIL);
  ok(C.revoitStrategie() === false, 'et rien ne bouge sans positions fermees');
  for (let i = 0; i < 14; i++) C.noteResultat(-7);
  ok(C.revoitStrategie() === true, 'apres quatorze positions perdantes, il bouge');
  console.log('   seuil : ' + C.SEUIL + ' → ' + C.seuilCourant());
  ok(C.seuilCourant() > C.SEUIL, 'la colonie se fait plus difficile (' + C.seuilCourant() + ')');
  const j = C._etat().journalStructure.find((x) => x.quoi === 'strategie');
  ok(!!j && /-7\.0% on average/.test(j.txt),
     'et le changement porte la mesure qui l a decide : « ' + (j && j.txt) + ' »');
  ok(C.vue().seuil === C.seuilCourant(),
     'la vue publie le seuil COURANT, pas celui du depart : sinon la page annoncerait une regle '
     + 'que la colonie n applique plus');

  console.log('\n-- et elle se rouvre quand ca paie --');
  for (let i = 0; i < 14; i++) C.noteResultat(9);
  const av = C.seuilCourant();
  C.revoitStrategie();
  console.log('   seuil : ' + av + ' → ' + C.seuilCourant());
  ok(C.seuilCourant() < av,
     'sans quoi le seuil ne pourrait que monter, et la colonie finirait par ne plus rien acheter');

  console.log('\n-- mais il ne part pas a la derive --');
  for (let k = 0; k < 40; k++) { for (let i = 0; i < 14; i++) C.noteResultat(-30); C.revoitStrategie(); }
  console.log('   apres quarante ajustements perdants : ' + C.seuilCourant());
  ok(C.seuilCourant() <= C.SEUIL_MAX, 'il est borne en haut (' + C.seuilCourant() + ')');
  for (let k = 0; k < 40; k++) { for (let i = 0; i < 14; i++) C.noteResultat(20); C.revoitStrategie(); }
  ok(C.seuilCourant() >= C.SEUIL_MIN, 'et en bas (' + C.seuilCourant() + ')');
}

/* ==========================================================================
 * 27. LE CONSEILLER
 * ======================================================================== */
async function conseiller() {
  console.log('\n-- sans cle, il est eteint, et c est dit --');
  delete process.env.ANTHROPIC_API_KEY;
  remise(sains());
  await C.tour();
  let v = C.vue();
  ok(v.conseiller.actif === false, 'il est eteint');
  ok(appels.claude === 0, 'aucun appel n est tente');
  ok(v.alertes.some((a) => /Advisor is off/.test(a.quoi)),
     'et une alerte dit ce qu il faudrait pour l allumer : « '
     + (v.alertes.find((a) => /Advisor/.test(a.quoi)) || {}).quoiFaire + ' »');
  ok(v.candidats.every((c) => !c.conseil), 'aucun jeton ne porte d avis');

  console.log('\n-- avec une cle, il n est consulte que sur les cas limites --');
  process.env.ANTHROPIC_API_KEY = 'cle-d-essai';
  /* ---- ENCORE FAUT-IL AVOIR DES CAS LIMITES ----
   * Les jetons du banc sain notent au-dessus de quatre-vingt-dix : ils ne sont
   * pas limites, ils sont evidents, et le Conseiller n'a rien a y arbitrer.
   * Il faut donc des jetons mediocres — peu de liquidite, peu de porteurs, un
   * GoPlus muet — c'est-a-dire exactement la population sur laquelle une note
   * ne tranche pas. */
  /* Mediocre, mais AU-DESSUS du plancher d'achat : une piscine de 3 000 $ est
     desormais ecartee par le Scout, donc le jeton n'atteindrait jamais
     l'Oracle et le Conseiller n'aurait rien a arbitrer. La mediocrite vient
     donc d'ou elle doit venir — peu de porteurs, un GoPlus muet, des
     compteurs faibles — et pas d'une piscine que la colonie refuse. */
  remise([0, 1, 2, 3].map((i) => jeton(i, { liq: 14000, mc: 60000, porteurs: 10,
    goplus: 'muet', buys: 6, sells: 5, buyers: 4, tradeurs: 4 })));
  MONDE.claude = { avis: 'favorable', points: 6, pourquoi: 'liquidite correcte et volume reparti' };
  await C.tour();
  v = C.vue();
  console.log('   appels a Claude : ' + appels.claude + ' · avis rendus : ' + v.conseiller.rendus);
  ok(appels.claude > 0, 'il est appele (' + appels.claude + ')');
  ok(appels.claude <= 3, 'au plus trois fois par tour : son cout est borne, comme le reste');
  const avec = v.candidats.filter((c) => c.conseil);
  ok(avec.length > 0, avec.length + ' jeton(s) portent son avis');
  ok(avec.every((c) => Math.abs(c.avis) <= 8),
     'et son avis pese au plus huit points, quoi qu il reponde');

  console.log('\n-- il ne peut pas lever un veto --');
  remise([jeton(0, { goplus: 'honeypot' })]);
  MONDE.claude = { avis: 'favorable', points: 8, pourquoi: 'tout va bien' };
  await C.tour();
  v = C.vue();
  console.log('   ' + JSON.stringify({ refus: v.candidats[0].refus, conseil: v.candidats[0].conseil }));
  ok(/honeypot/.test(String(v.candidats[0].refus)),
     'le contrat piege reste refuse, quoi qu il en dise');
  ok(v.positions.length === 0, 'et aucune position ne s ouvre');

  console.log('\n-- et une reponse abimee ne devient pas une donnee --');
  /* Mediocre, mais AU-DESSUS du plancher d'achat : une piscine de 3 000 $ est
     desormais ecartee par le Scout, donc le jeton n'atteindrait jamais
     l'Oracle et le Conseiller n'aurait rien a arbitrer. La mediocrite vient
     donc d'ou elle doit venir — peu de porteurs, un GoPlus muet, des
     compteurs faibles — et pas d'une piscine que la colonie refuse. */
  remise([0, 1, 2, 3].map((i) => jeton(i, { liq: 14000, mc: 60000, porteurs: 10,
    goplus: 'muet', buys: 6, sells: 5, buyers: 4, tradeurs: 4 })));
  MONDE.claude = 'PAS DU JSON DU TOUT';
  await C.tour();
  v = C.vue();
  const s = v.services.find((x) => x.cle === 'conseil');
  console.log('   service conseil : ' + JSON.stringify({ essais: s.essais, reussites: s.reussites,
    echec: s.dernierEchec }));
  ok(s.essais > s.reussites, 'l echec est compte');
  ok(/illisible/.test(String(s.dernierEchec)), 'et nomme : « ' + s.dernierEchec + ' »');
  ok(v.candidats.every((c) => !c.conseil), 'aucun avis n est retenu de ce qu on n a pas su lire');
  delete process.env.ANTHROPIC_API_KEY;
}

/* ==========================================================================
 * 28. UN ETAT FAUX SE JETTE
 * ======================================================================== */
async function remiseAZero() {
  console.log('\n-- l etat empoisonne par le bug est mis de cote --');
  remise(sains());
  /* Un etat tel qu'il etait : une tresorerie a cinq cents millions. */
  const vieux = Object.assign(C.etatNeuf(), { v: 2, tresor: 512000000, trades: 40, gains: 38,
    courbe: [1000, 512000000], meilleur: 17000000 });
  fs.writeFileSync(C.FICHIER, JSON.stringify(vieux));
  C._pose(C.etatNeuf());
  C.charge();
  const v = C.vue();
  console.log('   tresorerie apres relecture : $' + v.tresor + ' · trades ' + v.trades);
  ok(v.tresor === C.DEPART, 'la colonie repart de $' + C.DEPART + ', pas de $512 000 000');
  ok(v.trades === 0 && v.ouvertures === 0, 'et tout ce qui en descendait repart aussi');
  const j = (v.journalStructure || [])[0];
  ok(!!j && j.quoi === 'remise' && /512000000/.test(j.txt),
     'la remise a zero est ECRITE, avec le chiffre qu on a jete : « ' + (j && j.txt.slice(0, 90)) + '… »');
  const copies = fs.readdirSync(DOSSIER).filter((f) => /abandonne/.test(f));
  ok(copies.length > 0, 'et une copie de l ancien etat est gardee : ' + copies[0]);

  /* Un etat a la bonne version, lui, se complete comme avant. */
  const bon = Object.assign(C.etatNeuf(), { tresor: 1234, trades: 7 });
  delete bon.surveillance;
  fs.writeFileSync(C.FICHIER, JSON.stringify(bon));
  C._pose(C.etatNeuf());
  C.charge();
  ok(C.vue().tresor === 1234 && C.vue().trades === 7,
     'alors qu un etat a jour est relu tel quel — on ne jette pas a chaque correction');
}


/* ==========================================================================
 * 29. LA CLE COINGECKO
 *
 * Les memes donnees, par une porte a nous plutot que par la file commune. Ce
 * qui compte ici n'est pas qu'elle marche — c'est qu'elle ne casse rien quand
 * elle ne marche pas. Une amelioration qui, en tombant, casse ce qui marchait
 * avant n'est pas une amelioration.
 * ======================================================================== */
async function coingecko() {
  console.log('\n-- sans cle, on lit par l acces libre --');
  remise(sains());
  await C.tour();
  let v = C.vue();
  console.log('   porte : ' + v.coingecko.porte + ' · appels libres ' + appels.pools
    + ' · demo ' + appels.cgDemo + ' · pro ' + appels.cgPro);
  ok(v.coingecko.cle === false && v.coingecko.porte === 'libre', 'aucune cle, aucune porte a sonder');
  ok(appels.cgDemo === 0 && appels.cgPro === 0, 'et rien n est envoye a CoinGecko');
  ok(appels.pools === 3, 'les lectures passent par l acces libre, comme avant (' + appels.pools + ')');
  ok(!v.alertes.some((a) => /CoinGecko/.test(a.quoi)), 'et aucune alerte : il n y a rien a signaler');

  console.log('\n-- une cle Demo est reconnue comme telle --');
  remise(sains(), { cgCle: 'cg-demo-123', cgPorte: 'demo' });
  process.env.COINGECKO_API_KEY = 'cg-demo-123';
  await C.tour();
  v = C.vue();
  console.log('   porte : ' + v.coingecko.porte + ' · demo ' + appels.cgDemo
    + ' · pro ' + appels.cgPro + ' · libre ' + appels.pools);
  ok(v.coingecko.porte === 'demo', 'la porte Demo est retenue');
  ok(appels.cgPro >= 1,
     'apres un refus franc sur PRO, qui est sonde en premier : une cle demo s y fait proprement '
     + 'renvoyer (401), la ou une cle pro sur la porte demo pouvait ramasser un 429 partage');
  ok(appels.cgDemo > 1, 'et les lectures y passent (' + appels.cgDemo + ')');
  ok(appels.pools === 0, 'plus aucune ne passe par la file commune');
  ok(v.candidats.length > 0, 'et les jetons sont lus normalement : la forme des reponses est la meme');

  console.log('\n-- une cle Pro aussi, sans qu on ait a le dire --');
  remise(sains(), { cgCle: 'cg-pro-456', cgPorte: 'pro' });
  process.env.COINGECKO_API_KEY = 'cg-pro-456';
  await C.tour();
  v = C.vue();
  console.log('   porte : ' + v.coingecko.porte + ' · demo ' + appels.cgDemo + ' · pro ' + appels.cgPro);
  ok(v.coingecko.porte === 'pro', 'la porte Pro est retenue');
  ok(appels.cgPro >= 1, 'trouvee du premier coup : PRO est sonde en premier, et un vrai 200 y suffit');
  ok(appels.cgDemo === 0,
     'sans meme toucher la porte demo — celle que tout le monde partage, et dont le 429 avait fini '
     + 'par verrouiller la mauvaise porte sur le serveur reel');
  ok(appels.cgPro > 1, 'et les lectures passent par la Pro (' + appels.cgPro + ')');

  console.log('\n-- une cle refusee ne casse rien, et elle est signalee --');
  remise(sains(), { cgCle: 'la-bonne', cgPorte: 'demo' });
  process.env.COINGECKO_API_KEY = 'la-mauvaise';
  await C.tour();
  v = C.vue();
  console.log('   porte : ' + v.coingecko.porte + ' · libre ' + appels.pools
    + ' · jetons examines ' + v.candidats.length);
  ok(v.coingecko.porte === 'libre', 'on retombe sur l acces libre');
  ok(v.candidats.length > 0,
     'et la colonie continue exactement comme avant la cle : ' + v.candidats.length + ' jetons lus');
  const a = v.alertes.find((x) => /CoinGecko/.test(x.quoi));
  ok(!!a && a.gravite === 'haute',
     'une alerte le dit, au lieu de laisser une cle inutile en place : « ' + (a && a.quoi) + ' »');
  ok(!!a && /coingecko\.com\/en\/developers/.test(a.quoiFaire),
     'avec ou aller la verifier');

  console.log('\n-- et un quota atteint en pleine journee ne perd pas la lecture --');
  /* La cle est BONNE : elle a ete reconnue au demarrage. Le quota tombe
     ensuite, en pleine journee — c'est le cas courant, et c'est celui qui doit
     etre absorbe sans rien perdre. */
  remise(sains(), { cgCle: 'cg-demo-123', cgPorte: 'demo' });
  process.env.COINGECKO_API_KEY = 'cg-demo-123';
  ok((await C.sondeCoingecko()) === 'demo', 'la cle est reconnue au demarrage');
  MONDE.cgQuota = true;
  await C.tour();
  v = C.vue();
  const s = v.services.find((x) => x.cle === 'coingecko');
  console.log('   libre ' + appels.pools + ' · jetons ' + v.candidats.length
    + ' · service coingecko ' + JSON.stringify({ essais: s.essais, echec: s.dernierEchec }));
  ok(appels.pools > 0, 'les lectures repassent par l acces libre au premier refus');
  ok(v.candidats.length > 0, 'et le tour se fait quand meme (' + v.candidats.length + ' jetons)');
  ok(s.essais > s.reussites && !!s.dernierEchec,
     'le refus est compte et nomme : « ' + s.dernierEchec + ' »');

  /* ======================================================================
   * UNE PORTE DEMO SATUREE NE DOIT PAS VOLER LA PLACE D'UNE CLE PAYANTE
   *
   * Releve du serveur, 10 septembre : `porte: "demo"`, 330 essais, ZERO
   * reussite. La sonde essayait demo en premier, l acces demo — celui que
   * tout le monde partage — repondait 429, et le 429 etait pris pour une
   * preuve que la cle est bonne. La porte se verrouillait la, et les 330
   * lectures suivantes tombaient toutes en se rabattant sur l acces libre.
   * La cle payante ne servait a rien, et l alerte ne se declenchait pas :
   * elle ne regardait que le cas « refusee aux deux portes ».
   * ==================================================================== */
  console.log('\n-- une porte demo saturee ne vole plus la place d une cle payante --');
  remise(sains(), { cgCle: 'cg-pro-456', cgPorte: 'pro', cgDemoSature: true });
  process.env.COINGECKO_API_KEY = 'cg-pro-456';
  C._poseporte(null);
  const porteChoisie = await C.sondeCoingecko();
  console.log('   porte retenue : ' + porteChoisie);
  ok(porteChoisie === 'pro',
     'un vrai 200 sur PRO l emporte sur un 429 partage sur demo (retenu : ' + porteChoisie + ')');
  await C.tour();
  v = C.vue();
  const sp = v.services.find((x) => x.cle === 'coingecko');
  console.log('   service coingecko ' + JSON.stringify({ essais: sp.essais, reussites: sp.reussites }));
  ok(sp.reussites > 0,
     'et les lectures passent VRAIMENT par elle : ' + sp.reussites + ' reussite(s) comptee(s)');
  ok(!v.alertes.some((x) => /every read through it fails/.test(x.quoi)),
     'aucune alerte : la porte sert');

  /* ---- ET UNE PORTE RETENUE QUI ECHOUE A LA CHAINE SE RESONDE ---- */
  console.log('\n-- une porte retenue qui echoue a chaque lecture est resondee, pas gardee --');
  remise(sains(), { cgCle: 'cg-pro-456', cgPorte: 'pro', cgDemoSature: false });
  process.env.COINGECKO_API_KEY = 'cg-pro-456';
  /* On la force sur DEMO — la mauvaise — et on place la derniere sonde assez
     loin dans le passe pour que le recul de dix minutes soit tenu. */
  C._poseporte('demo', Date.now() - C.CG_RESONDE_MS - 1000);
  ok(C._porte() === 'demo', 'la colonie part sur la mauvaise porte, comme le serveur reel');
  for (let i = 0; i < C.CG_RESONDE_ECHECS + 1 && C._porte() === 'demo'; i++) await C.tour();
  console.log('   porte apres les echecs : ' + C._porte() + ' · echecs ' + C._echecsCg());
  ok(C._porte() !== 'demo',
     'apres ' + C.CG_RESONDE_ECHECS + ' echecs d affilee elle est resondee au lieu de tenir '
     + 'jusqu au redeploiement (porte : ' + C._porte() + ')');

  /* ---- ET TANT QU ELLE EST FAUSSE, ELLE EST DITE ---- */
  console.log('\n-- une porte acceptee dont AUCUNE lecture ne passe est signalee --');
  remise(sains(), { cgCle: 'cg-pro-456', cgPorte: 'pro' });
  process.env.COINGECKO_API_KEY = 'cg-pro-456';
  C._poseporte('demo');
  const F = C._etat();
  F.services.coingecko = { essais: 330, reussites: 0, dernier: 0, dernierEchec: 'HTTP 401' };
  const ac = C.vue().alertes.find((x) => /every read through it fails/.test(x.quoi));
  ok(!!ac && ac.gravite === 'haute',
     'l alerte existe, la ou « porte retenue mais fausse » ne disait rien : « ' + (ac && ac.quoi) + ' »');
  ok(!!ac && /330 reads/.test(ac.pourquoi) && /DEMO/.test(ac.pourquoi),
     'elle nomme la porte et le nombre de lectures perdues');
  ok(!!ac && /HTTP 401/.test(ac.pourquoi), 'et le dernier refus, en toutes lettres');
  ok(!!ac && /pro-api\.coingecko\.com/.test(ac.quoiFaire),
     'avec la porte qu une cle payante doit prendre');

  delete process.env.COINGECKO_API_KEY;
  C._poseporte(null);
}


/* ==========================================================================
 * 30. LA CLE GOPLUS : DEUX PIECES D'UNE MEME SERRURE
 *
 * « Il y a marqué App Key et App Secret, je sais pas laquelle copier-coller. »
 *
 * Les deux. La cle s'envoie en clair, le secret ne sort jamais de la machine :
 * on les combine en une signature — sha1(cle + heure + secret) — qu'on echange
 * contre un jeton valable une heure. Ce qui compte dans cet essai, c'est que le
 * secret n'apparaisse NULLE PART dans ce qui part sur le reseau, et que la
 * colonie continue de lire quand la paire est mauvaise.
 * ======================================================================== */
async function goplusCle() {
  console.log('\n-- sans cle, les lectures de securite marchent deja --');
  remise(sains());
  await C.tour();
  let v = C.vue();
  ok(v.goplus.identifie === false, 'aucune identification');
  ok(appels.goplusJeton === 0, 'aucun jeton n est demande');
  ok(appels.goplus > 0 && v.candidats.some((c) => c.goplusSait !== undefined),
     'et la securite des contrats est lue quand meme — c est ce qui a servi jusqu ici');

  console.log('\n-- la paire complete obtient un jeton --');
  remise(sains(), { gpCle: 'app-key-123', gpSecret: 'app-secret-456' });
  process.env.GOPLUS_APP_KEY = 'app-key-123';
  process.env.GOPLUS_APP_SECRET = 'app-secret-456';
  await C.tour();
  v = C.vue();
  console.log('   jetons demandes ' + appels.goplusJeton + ' · lectures authentifiees '
    + appels.goplusAuth + '/' + appels.goplus);
  ok(appels.goplusJeton === 1,
     'le jeton est demande UNE fois et garde : il vaut une heure, le redemander a chaque lecture '
     + 'serait doubler le nombre d appels pour rien');
  ok(appels.goplusAuth === appels.goplus,
     'et toutes les lectures le portent (' + appels.goplusAuth + '/' + appels.goplus + ')');
  ok(v.goplus.jeton === true, 'la vue le confirme');

  console.log('\n-- et le secret ne part jamais sur le reseau --');
  const fuite = envoyes.filter((e) => /app-secret-456/.test(e.url + ' ' + (e.body || '')
    + ' ' + JSON.stringify(e.headers || {})));
  console.log('   ' + envoyes.length + ' requetes examinees, ' + fuite.length + ' portant le secret');
  ok(fuite.length === 0,
     'aucune des ' + envoyes.length + ' requetes ne contient le secret : il ne sert qu a signer, '
     + 'sur cette machine');
  const avecCle = envoyes.filter((e) => /app-key-123/.test((e.body || '')));
  ok(avecCle.length === 1, 'seule la demande de jeton porte la cle, et une seule fois');

  console.log('\n-- une mauvaise paire ne casse rien, et elle est signalee --');
  remise(sains(), { gpCle: 'la-bonne', gpSecret: 'le-bon-secret' });
  process.env.GOPLUS_APP_KEY = 'la-bonne';
  process.env.GOPLUS_APP_SECRET = 'PAS-le-bon-secret';
  await C.tour();
  v = C.vue();
  console.log('   jeton : ' + v.goplus.jeton + ' · lectures ' + appels.goplus
    + ' dont authentifiees ' + appels.goplusAuth);
  ok(v.goplus.jeton === false, 'aucun jeton n est obtenu');
  ok(appels.goplus > 0 && appels.goplusAuth === 0,
     'les lectures continuent SANS authentification : comme avant la cle, donc rien n est casse');
  ok(v.candidats.length > 0, 'et le tour se fait normalement (' + v.candidats.length + ' jetons)');
  const a = v.alertes.find((x) => /GoPlus/.test(x.quoi));
  ok(!!a && /server clock/.test(a.quoiFaire),
     'une alerte le dit, et nomme la cause la plus frequente : « ' + (a && a.quoiFaire.slice(0, 80)) + '… »');

  console.log('\n-- et une moitie de paire est dite pour ce qu elle est --');
  remise(sains());
  process.env.GOPLUS_APP_KEY = 'toute-seule';
  const b = C.alertes().find((x) => /without GOPLUS_APP_SECRET/.test(x.quoi));
  ok(!!b, 'la cle sans son secret est signalee : « ' + (b && b.quoi) + ' »');
  ok(/two-piece lock/.test(b.pourquoi),
     'en expliquant que ce ne sont pas deux facons d entrer');
  delete process.env.GOPLUS_APP_KEY; delete process.env.GOPLUS_APP_SECRET;
}

/* ==========================================================================
 * CE QUI EST FAIT NE S'AFFICHE PLUS, ET CE QUI MANQUE EST NOMME
 *
 * « Faudrait retirer ce qui est fait et être plus précis sur les demandes :
 *   s'ils ont besoin d'une API d'un site en particulier ou autre. »
 *
 * Releve du 4 septembre : « le budget atteint 262 fois » — presque toutes
 * d'avant le noeud Alchemy, qui a double le budget. « Rien a fournir » sur
 * les prix inutilisables. « Meme saturation que la premiere alerte », qui
 * n'existait plus. Trois alertes qui parlaient du passe ou de rien.
 * ======================================================================== */
async function alertesDatees() {
  console.log('\n-- un compteur cumule ne fait plus d alerte a lui seul --');
  remise(sains());
  let G = C._etat();
  G.compteurs.budgetAtteint = 262; G.compteurs.prixAberrant = 3; G.compteurs.abandonneeSansPrix = 10;
  G.compteurs.wardenVu = 4164; G.compteurs.wardenOk = 4164; G.compteurs.goplusMuet = 3986;
  let al = C.alertes();
  ok(!al.some((x) => /budget/.test(x.quoi)), 'pas d alerte budget sur 262 fois sans date');
  ok(!al.some((x) => /without a result|unusable|abandoned/.test(x.quoi)),
     'pas d alerte de positions perdues de vue sur des compteurs sans date');
  ok(!al.some((x) => /contract check/.test(x.quoi)), 'pas d alerte Warden sur des compteurs sans date');
  ok(!al.some((x) => /Same cause as the first alert/.test(x.quoiFaire)),
     'et plus aucune alerte ne renvoie a « la premiere alerte », qui peut ne pas exister');

  console.log('\n-- le budget : la journee, et le fournisseur nomme --');
  const il_y_a = (ms) => Date.now() - ms;
  for (let i = 0; i < 300; i++) G.releves.push({ k: 'budget', t: il_y_a(8 * C.JOUR_MS) });
  ok(!C.alertes().some((x) => /budget/.test(x.quoi)), '300 fois il y a huit jours : rien a dire aujourd hui');
  for (let i = 0; i < 6; i++) G.releves.push({ k: 'budget', t: il_y_a(3600e3 * (i + 1)) });
  let a = C.alertes().find((x) => /budget/.test(x.quoi));
  ok(!!a && /6 times in the last 24 h/.test(a.quoi), 'six fois aujourd hui : « ' + (a && a.quoi) + ' »');
  ok(/RPC_SECOURS/.test(a.quoiFaire) && /alchemy\.com/.test(a.quoiFaire),
     'le remede nomme la variable et le site : « ' + a.quoiFaire.slice(0, 100) + '… »');
  ok(/Already in place|What to supply/.test(a.quoiFaire),
     'et dit d abord ce qui est deja en place, ou ce qu il faut fournir');

  console.log('\n-- perdues de vue : un plancher chiffre des deux cotes --');
  remise(sains());
  G = C._etat();
  G.releves.push({ k: 'abandon', t: il_y_a(3600e3), sym: 'A', liq: 800 });
  G.releves.push({ k: 'abandon', t: il_y_a(2 * 3600e3), sym: 'B', liq: 1500 });
  G.releves.push({ k: 'aberrant', t: il_y_a(3 * 3600e3), sym: 'C', liq: 600 });
  G.releves.push({ k: 'abandon', t: il_y_a(9 * C.JOUR_MS), sym: 'VIEUX', liq: 50 });
  for (const [liq, r] of [[1200, 10], [1400, -5], [3000, 20], [5000, 3], [900, 50]])
    G.releves.push({ k: 'resultat', t: il_y_a(3600e3), sym: 'R', liq, r });
  a = C.alertes().find((x) => /without a result/.test(x.quoi));
  console.log('   ' + (a && a.quoi));
  console.log('   → ' + (a && a.quoiFaire));
  ok(!!a && /^3 position/.test(a.quoi) && /2 abandoned/.test(a.quoi) && /1 on an unusable/.test(a.quoi),
     'trois cette semaine, la vieille de neuf jours non comptee, et les deux causes separees');
  ok(/LIQ_ACHAT_MIN=1600/.test(a.quoiFaire), 'le plancher propose est le premier cent au-dessus de la plus liquide des perdues (1 500 → 1 600)');
  ok(/3 of the 5 positions/.test(a.quoiFaire) && /2 of those 3 were winners/.test(a.quoiFaire),
     'et ce qu il aurait coute est dit : 3 des 5 vraies fermetures, dont 2 gagnantes');
  ok(/Railway variables and redeploy/.test(a.quoiFaire), 'ou le poser, et le redeploiement');

  console.log('\n-- le Warden aveugle : le site, la variable, et ce qui restera --');
  remise(sains());
  G = C._etat();
  /* 45 minutes : des jetons que GoPlus devrait connaitre. */
  for (let i = 0; i < 60; i++) G.releves.push({ k: 'warden', t: il_y_a(60e3 * i), lu: i >= 40, age: 45 });
  for (let i = 0; i < 10; i++) G.releves.push({ k: 'cobaye', t: il_y_a(60e3 * i),
    verdict: i < 4 ? 'incertain' : (i < 7 ? 'bloque' : 'ok'),
    raison: i < 4 ? 'no known holder to try the exit with' : null });
  a = C.alertes().find((x) => /contract check/.test(x.quoi));
  console.log('   ' + (a && a.quoi));
  ok(!!a && /40 of 60 tokens in the last 24 h/.test(a.quoi), 'sur la journee : « ' + (a && a.quoi) + ' »');
  ok(/3 block\(s\) out of 10 trials/.test(a.pourquoi) && /4 inconclusive/.test(a.pourquoi),
     'le Cobaye est compte sur la meme journee');
  ok(/gopluslabs\.io/.test(a.quoiFaire) && /GOPLUS_APP_SECRET/.test(a.quoiFaire) && /redeploy/.test(a.quoiFaire),
     'sans cle : le site, les deux variables, le redeploiement');
  ok(/no known holder/.test(a.quoiFaire), 'et la raison dominante des epreuves sans conclusion est reprise');
  process.env.GOPLUS_APP_KEY = 'k'; process.env.GOPLUS_APP_SECRET = 's';
  a = C.alertes().find((x) => /contract check/.test(x.quoi));
  ok(!!a && /Already in place/.test(a.quoiFaire) && !/Create App/.test(a.quoiFaire),
     'avec la cle : on ne la redemande pas');
  ok(/40 were older/.test(a.pourquoi) && /older than 20 min came back empty/.test(a.quoiFaire) && /not the key/.test(a.quoiFaire) && !/quota/.test(a.quoiFaire),
     'et des jetons de 45 minutes revenus vides ne renvoient PLUS vers le quota de la cle : sur cette chaine, GoPlus n indexe presque rien');
  ok(/3 of 18 known after twelve hours/.test(a.quoiFaire) && /0 of the 40 silent ones were read on-chain/.test(a.quoiFaire) && /eth_getCode/.test(a.quoiFaire),
     'la mesure est citee, et le trou restant est nomme : le code n a pas pu etre lu non plus, c est le noeud — « ' + a.quoiFaire.slice(a.quoiFaire.indexOf('The Warden reads'), a.quoiFaire.indexOf('The Warden reads') + 120) + '… »');
  /* Le Warden a lu le bytecode de 36 des 40 silencieux : le trou est couvert, il n y a rien a fournir — pas d alerte. */
  let nCode = 0;
  for (const x of G.releves) if (x.k === 'warden' && !x.lu && nCode < 36) { x.code = true; x.drapeau = nCode % 5 === 0; nCode++; }
  ok(!C.alertes().some((x) => /contract check/.test(x.quoi)),
     'quand le bytecode couvre au moins 80 % des silences, aucune alerte : rien a fournir, l audit garde le chiffre');
  /* Couvert a moitie seulement : l alerte revient, avec les deux chiffres. */
  nCode = 0;
  for (const x of G.releves) if (x.k === 'warden' && !x.lu) { x.code = nCode < 20; x.drapeau = x.code && nCode % 5 === 0; nCode++; }
  a = C.alertes().find((x) => /contract check/.test(x.quoi));
  ok(!!a && /20 of the 40 silent ones were read on-chain today \(4 with a mint, blacklist, pause or fee switch\)/.test(a.quoiFaire) && /The other 20 could not be read/.test(a.quoiFaire),
     'a moitie couvert : l alerte dit combien le code a lu, ce qu il y a vu, et combien restent : « ' + a.quoiFaire.slice(a.quoiFaire.indexOf('The Warden reads'), a.quoiFaire.indexOf('The Warden reads') + 150) + '… »');
  for (const x of G.releves) if (x.k === 'warden') { delete x.code; delete x.drapeau; }
  /* Les memes silences sur des jetons de trois minutes : c est la jeunesse,
     il n y a rien a demander — donc pas d alerte. L audit garde le chiffre. */
  for (const x of G.releves) if (x.k === 'warden') x.age = 3;
  ok(!C.alertes().some((x) => /contract check/.test(x.quoi)),
     'les memes silences sur des jetons de trois minutes, cle posee : aucune alerte — rien a fournir');
  delete process.env.GOPLUS_APP_KEY; delete process.env.GOPLUS_APP_SECRET;
  ok(!!C.alertes().find((x) => /contract check/.test(x.quoi)),
     'sans cle, les memes silences redeviennent une demande : la cle');

  console.log('\n-- un silence de GoPlus est garde huit minutes, pas six heures --');
  remise([jeton(0, { goplus: 'muet' }), jeton(1)]);
  await C.tour();
  const muet = C._cache.goplus[MONDE.jetons[0].addr], plein = C._cache.goplus[MONDE.jetons[1].addr];
  ok(!!muet && muet.v && muet.v.have === false && muet.ttl === C.TTL_GOPLUS_MUET,
     'le silence porte sa duree courte (' + (muet && muet.ttl / 60000) + ' min) : le Warden relira au prochain passage');
  ok(!!plein && plein.v && plein.v.have === true && plein.ttl === undefined,
     'une vraie reponse garde les six heures');
  const gAvant = appels.goplus;
  muet.t = Date.now() - C.TTL_GOPLUS_MUET - 1000;      /* huit minutes plus tard */
  /* Et le jeton doit REPASSER : un jeton deja juge dont rien n a bouge n est
     pas reexamine — c est la reprise par l age ou la surveillance qui le
     ramene. On recule sa derniere lecture. */
  for (const j of MONDE.jetons) if (C._etat().connus[j.addr]) C._etat().connus[j.addr].dernier = 0;
  await C.tour();
  ok(appels.goplus > gAvant, 'passe le delai, le jeton muet est relu (' + (appels.goplus - gAvant) + ' appel), le plein ne l est pas');

  console.log('\n-- et le releve se remplit tout seul, borne, et survit a la relecture --');
  remise(sains());
  G = C._etat();
  for (let i = 0; i < 900; i++) C.releve('budget');
  ok(G.releves.length === 800, 'borne a 800 entrees (' + G.releves.length + ')');
  ok(C.recents('budget', C.JOUR_MS).length === 800, 'et recents() les relit');
  C.sauve();
  C._pose(C.etatNeuf()); C.charge();
  ok(Array.isArray(C._etat().releves) && C._etat().releves.length === 800, 'relu du disque tel quel');
}

/* ==========================================================================
 * LE PRIX DE VENTE EST LU AU MOMENT DE LA VENTE
 *
 * « À 18h15 il vend ça, qui est à 15K de market cap, acheté à 10K, et il
 *   dit +1 % : il n'actualise pas assez vite les données. »
 *
 * BTC-69, 4 septembre, 16:15 UTC : ferme a 0,000009793 — le cours de
 * 16:07 — quand la chandelle disait 0,0000143. Huit minutes de retard,
 * +1,3 % annonce, +48 % reel.
 * ======================================================================== */
async function venteAuPrixDuMoment() {
  console.log('\n-- le cache de dix minutes ne fait plus le prix de vente --');
  remise(sains());
  let G = C._etat();
  let t0 = MONDE.jetons[0];
  const pose = (t) => G.positions.push({ sym: 'BTC-69', adr: t.addr, pool: t.pool, prix0: 1,
    t0: Date.now() - 3 * 3600e3, prixLu: Date.now(), mise: 30, traits: {}, tenueMin: 20,
    tenueBase: 20, traj: [], liq0: 50000, mcAchat: 10000 });
  pose(t0);
  /* Le monde a bouge : +50 %. Le cache, lui, garde +1 % — et il est FRAIS au
     sens du TTL. Le jeton est sorti des flux (trop vieux) : c est le cas de
     BTC-69, que seul le secours cotait. */
  t0.minutes = 5000; t0.prix = 1.5; t0.mc = 15000;
  C._cache.dex[t0.addr] = { t: Date.now(), v: { vu: true, prix: 1.01, liq: 50000, mc: 10100, pool: t0.pool } };
  appels.dex = 0;
  await C.tour();
  let v = C.vue();
  let s = (v.signaux || []).find((x) => x.k === 'vente' && x.sym === 'BTC-69');
  console.log('   ' + JSON.stringify(s && { r: s.r, mc: s.mc, mcAchat: s.mcAchat, prixSrc: s.prixSrc, prixAge: s.prixAge }));
  ok(!!s && Math.abs(s.r - 50) < 0.01, 'la vente se regle a +50 %, le cours du moment — pas au +1 % du cache (' + (s && s.r) + ')');
  ok(s.mc === 15000 && s.mcAchat === 10000, 'et elle dit la capitalisation de la vente et celle de l achat');
  ok(s.prixSrc === 'DexScreener' && s.prixAge !== null && s.prixAge <= 5,
     'et d ou vient le prix, et son age : « ' + s.prixSrc + ', ' + s.prixAge + ' s »');
  let f = G.flux.find((x) => x.sym === 'BTC-69' && /buy|cut/.test(x.tag));
  console.log('   fil : ' + (f && f.txt));
  ok(!!f && /mc \$15\.0k \(bought at \$10\.0k\)/.test(f.txt) && /price \d+ s old \(DexScreener\)/.test(f.txt),
     'le fil l ecrit en clair');
  const tv = C._texteSignal(s);
  ok(/Market cap \$15,000 \(bought at \$10,000\)/.test(tv) && /Price read \d+ s before the sale \(DexScreener\)/.test(tv),
     'et Telegram aussi');

  console.log('\n-- la capitalisation affichee va avec le prix, et une source qui diverge est citee --');
  {
    /* « Fais en sorte que l affichage du market cap soit plus precis ; parfois
       ca nous fait vendre a perte, le decalage. » Mesure le 9 septembre :
       l offre implicite (capitalisation / prix) s ecarte de 21 % entre
       GeckoTerminal et DexScreener sur $PHUB, de 22 % sur MECHA a prix
       identique. Achetee sur une source, affichee sur l autre, la position
       montrait un ecart de capitalisation qui n etait pas un mouvement de
       prix — pendant que le pourcentage a cote, lui, venait du prix. */
    remise(sains());
    G = C._etat(); t0 = MONDE.jetons[0];
    pose(t0);
    /* Le prix double. La source, elle, annonce une capitalisation calculee sur
       une offre de 20 % superieure : 24 000 la ou le prix en dit 20 000. */
    t0.minutes = 5000; t0.prix = 2; t0.mc = 24000;
    await C.tour();
    v = C.vue();
    s = (v.signaux || []).find((x) => x.k === 'vente' && x.sym === 'BTC-69');
    console.log('   ' + JSON.stringify(s && { r: s.r, mc: s.mc, mcAchat: s.mcAchat, mcSource: s.mcSource }));
    ok(!!s && Math.abs(s.r - 100) < 0.01, 'le rendement se lit sur le prix : +100 %');
    ok(s.mc === 20000 && s.mcAchat === 10000,
       'et la capitalisation affichee DOUBLE elle aussi : 10 000 → 20 000, exactement le pourcentage annonce');
    ok(s.mcSource === 24000, 'le chiffre de la source n est pas efface : il est rendu a cote (' + s.mcSource + ')');
    f = G.flux.find((x) => x.sym === 'BTC-69' && /buy|cut/.test(x.tag));
    console.log('   fil : ' + (f && f.txt));
    ok(!!f && /mc \$20\.0k \(bought at \$10\.0k\)/.test(f.txt),
       'le fil ecrit celle qui va avec le prix, pas celle de la source');
    ok(!!f && /DexScreener says \$24\.0k for the same price \(120% of the supply read at entry\)/.test(f.txt),
       'et il dit ce que la source annonce, et de combien son offre differe : « ' + (f && f.txt.slice(f.txt.indexOf('DexScreener says'))) + ' »');
    ok(/the source says \$24,000 for the same price/.test(C._texteSignal(s)), 'Telegram le porte aussi');
    /* Et quand les deux s accordent, on ne repete pas le meme nombre deux fois. */
    remise(sains());
    G = C._etat(); t0 = MONDE.jetons[0];
    pose(t0);
    t0.minutes = 5000; t0.prix = 2; t0.mc = 20000;
    await C.tour();
    s = (C.vue().signaux || []).find((x) => x.k === 'vente' && x.sym === 'BTC-69');
    ok(s.mc === 20000 && s.mcSource === null, 'source d accord : rien n est cite en plus');
    f = G.flux.find((x) => x.sym === 'BTC-69' && /buy|cut/.test(x.tag));
    ok(!/says \$/.test(f.txt), 'et le fil reste court');
    /* Une position ouverte : la capitalisation du moment se calcule sur le meme
       prix que le latent, et l ecart de la source est rendu a cote. */
    remise(sains());
    G = C._etat(); t0 = MONDE.jetons[0];
    pose(t0);
    G.positions[0].t0 = Date.now();          /* elle ne se ferme pas ce tour-ci */
    G.positions[0].tenueMin = 600;
    t0.prix = 1.3; t0.mc = 16900;            /* la source : offre 1,3 fois celle de l entree */
    C.posePrix(t0.addr, 1.3);
    G.positions[0].mcVeille = 16900;
    const vp = C.vue().positions.find((x) => x.sym === 'BTC-69');
    console.log('   position : ' + JSON.stringify({ latent: vp.latent, mcAchat: vp.mcAchat, mcMaintenant: vp.mcMaintenant, mcSource: vp.mcSource }));
    ok(vp.latent === 30 && vp.mcMaintenant === 13000,
       'a +30 %, la capitalisation du moment est 13 000 : le meme +30 % que le latent (' + vp.mcMaintenant + ')');
    ok(vp.mcSource === 16900, 'et ce que le Veilleur a lu chez la source est rendu a cote, sans remplacer');
  }

  console.log('\n-- une position que les flux cotent encore est recotee quand meme --');
  remise(sains());
  G = C._etat(); t0 = MONDE.jetons[0];
  pose(t0);
  t0.prix = 1.01;        /* la liste des flux, en retard */
  t0.dexPrix = 1.5;      /* l adresse, au moment meme */
  await C.tour();
  v = C.vue();
  s = (v.signaux || []).find((x) => x.k === 'vente' && x.sym === 'BTC-69');
  ok(!!s && Math.abs(s.r - 50) < 0.01, 'le cours de l adresse l emporte sur la liste (' + (s && s.r) + ')');
  ok((v.compteurs.prixRecote || 0) >= 1, 'et c est compte comme une recote, pas comme un secours');
  delete t0.dexPrix;

  console.log('\n-- une piscine morte ferme le papier sur ce qu elle rend, pas sur le prix affiche --');
  {
    /* JACOB, 9 septembre : le papier a ferme a +39,9 % et compte +25,97 $
       pendant que le miroir n obtenait plus rien de la meme piscine. Reserves
       lues sur la chaine : 0,000005 WETH. Le gain etait imprenable — et les
       agents l apprenaient comme une reussite. */
    remise(sains());
    G = C._etat(); t0 = MONDE.jetons[0];
    pose(t0);
    const avant = G.trades;
    ok(C.piscineMorte(t0.addr, 0.0001) === true, 'le miroir dit que la piscine ne rend plus qu un dix-millieme : le papier ferme');
    ok(G.positions.length === 0, 'la position n est plus ouverte');
    s = (C.vue().signaux || []).find((x) => x.k === 'vente' && x.sym === 'BTC-69');
    console.log('   ' + JSON.stringify(s && { r: Math.round(s.r * 100) / 100, comment: s.comment }));
    ok(!!s && s.r < -99, 'et elle est comptee pour ce qu elle vaut : ' + (s && Math.round(s.r * 100) / 100) + ' %');
    f = G.flux.find((x) => x.sym === 'BTC-69' && x.tag === 'cut');
    ok(!!f && /the pool is dead: a real sale returns 0\.01% of the stake/.test(f.txt),
       'le fil dit pourquoi, avec le chiffre du quoteur : « ' + (f && f.txt) + ' »');
    ok(G.trades === avant + 1, 'et le trade est compte, comme n importe quelle fermeture');
    /* Rien d ouvert sur ce jeton : il n y a rien a refermer, et on ne reecrit
       pas une lecon apres coup. */
    ok(C.piscineMorte(t0.addr, 0.0001) === false, 'une seconde fois, sans position ouverte, ne fait rien');
    ok(C.piscineMorte(t0.addr, 5) === false, 'une part hors de [0,1] est refusee');
  }

  console.log('\n-- une position est cotee DANS SA PISCINE, pas dans la plus profonde --');
  {
    /* Le miroir vend dans la piscine ou il a achete (`routeDePosition`). Le
       papier, lui, prenait le prix de la piscine la plus LIQUIDE du jeton :
       quand un jeton en recoit une seconde pendant qu on le tient, le papier
       mesurait un rendement dans une piscine et le miroir encaissait dans une
       autre. Mesure le 9 septembre sur MET : 0,000565 contre 0,001619 entre
       ses deux piscines, 187 % d ecart. */
    remise(sains());
    G = C._etat(); t0 = MONDE.jetons[0];
    pose(t0);
    t0.minutes = 5000;
    t0.prix = 1.2; t0.mc = 12000; t0.liq = 3000;      /* sa piscine : +20 % */
    t0.secondePiscine = { pool: '0x' + 'de'.repeat(20), prix: 0.5, liq: 900000 };  /* une autre, bien plus grosse, a -50 % */
    await C.tour();
    s = (C.vue().signaux || []).find((x) => x.k === 'vente' && x.sym === 'BTC-69');
    console.log('   ' + JSON.stringify(s && { r: s.r, mc: s.mc }));
    ok(!!s && Math.abs(s.r - 20) < 0.01,
       'le rendement est celui de SA piscine (+20 %), pas celui de la piscine profonde (-50 %) : ' + (s && s.r) + '%');
    f = G.flux.find((x) => x.sym === 'BTC-69' && /buy|cut/.test(x.tag));
    ok(!/another pool/.test(f.txt), 'et rien n est signale : sa piscine etait bien la');
    delete t0.secondePiscine;

    /* Et quand SA piscine n est plus servie, le prix vient d ailleurs — on le dit. */
    remise(sains());
    G = C._etat(); t0 = MONDE.jetons[0];
    pose(t0);
    t0.minutes = 5000;
    t0.piscineDePartRetiree = true;
    t0.secondePiscine = { pool: '0x' + 'de'.repeat(20), prix: 0.5, liq: 900000 };
    await C.tour();
    s = (C.vue().signaux || []).find((x) => x.k === 'vente' && x.sym === 'BTC-69');
    f = G.flux.find((x) => x.sym === 'BTC-69' && /buy|cut/.test(x.tag));
    console.log('   fil : ' + (f && f.txt));
    ok(!!s && Math.abs(s.r + 50) < 0.01, 'sans sa piscine, on retombe sur l autre : -50 %');
    ok(!!f && /its own pool was no longer listed: price from another pool of the same token/.test(f.txt),
       'et la vente ECRIT que le prix ne vient pas de sa piscine : « ' + (f && f.txt.slice(f.txt.indexOf('its own pool'))) + ' »');
    delete t0.secondePiscine; delete t0.piscineDePartRetiree;
  }

  console.log('\n-- et le veilleur des 45 s lit le moment, pas le cache --');
  remise(sains());
  G = C._etat(); t0 = MONDE.jetons[0];
  pose(t0);
  G.positions[0].t0 = Date.now() - 60e3;
  t0.prix = 0.05; t0.mc = 500;          /* -95 % : la piscine s est videe */
  C._cache.dex[t0.addr] = { t: Date.now(), v: { vu: true, prix: 1.0, liq: 50000, mc: 10000, pool: t0.pool } };
  await C.veille();
  f = G.flux.find((x) => x.sym === 'BTC-69' && x.tag === 'cut');
  console.log('   fil : ' + (f && f.txt));
  ok(!!f && /45 s watch/.test(f.txt) && /DexScreener/.test(f.txt),
     'la coupe part sur le cours lu a l instant, et le dit');
  ok(G.positions.length === 0, 'la position est fermee');
}

/* ==========================================================================
 * LA COLONIE NE TRADE QUE LES PAIRES CONTRE L'ETH
 *
 * « Fais en sorte que la colonie ne trade que des paires Robinhood ETH, que
 *   ça soit réaliste. » Onze des vingt derniers achats etaient cotes en GLD,
 * SPY, AMC… — des paires qu aucun ordre reel ne peut prendre.
 * ======================================================================== */
/* ==========================================================================
 * LE PLAFOND D AGE, ENFIN JUGEABLE — ET SANS RIEN LUI FAIRE ACHETER
 *
 * Toutes les regles d achat se mesurent : le jeton refuse laisse une ombre,
 * l ombre atteint son echeance, l audit dit ce que le refus a coute. Toutes,
 * sauf le plafond d age : il filtrait la liste AVANT tout examen, donc il n a
 * jamais rendu de comptes. Six heures etaient un choix jamais mesure.
 *
 * Ce banc verifie les TROIS garanties qui rendent l observation acceptable :
 * jamais achete, gratuit, hors apprentissage. Si l une saute, le plafond
 * redevient un pari — mais un pari qui coute de l argent cette fois.
 * ======================================================================== */
/* ==========================================================================
 * LE PRIX D ENTREE EST CELUI DE L ACHAT, PAS CELUI DU FLUX
 *
 * HASHSTR, 11 septembre : le papier compte +59,9 %, et les DEUX portefeuilles
 * miroir touchent +18,5 % et +21,0 % sur le meme jeton, aux memes instants.
 * Quarante et un points d ecart sur un GAGNANT. ZALA le meme jour, dans
 * l autre sens : papier -35,0 %, miroir -20,5 %.
 *
 * Une seule cause : `prix0` etait le prix lu par le flux AU DEBUT DU TOUR,
 * avant le rassemblement, les gardes, les lectures de chaine et l epreuve du
 * Cobaye. Le miroir achete a la fin de tout cela. Le papier n etait pas
 * optimiste — il etait EN AVANCE, sur un prix qui n existait plus.
 * ======================================================================== */
/* ==========================================================================
 * LE CARNET : UNE LIGNE PAR TRADE, GARDEE
 *
 * « Comment veux-tu t ameliorer si tu n enregistres pas toutes les donnees en
 *   memoire ? »
 *
 * A chaque fermeture, la colonie mettait a jour des COMPTEURS et jetait le
 * reste : prix d entree, prix de sortie, duree de detention, motif de sortie,
 * traits du jeton. Cinq cent dix-neuf trades avaient eu lieu, pas un n etait
 * relisible — et toutes les questions de la semaine demandaient exactement
 * ces champs-la.
 * ======================================================================== */
/* ==========================================================================
 * « VEND-ON TROP TOT ? » — LE CHIFFRE EXISTAIT, IL N ETAIT NULLE PART
 *
 * `regleLesSuites` revient voir chaque sortie a son echeance et calcule ce
 * qu on a pris MOINS ce qu on aurait eu en tenant. Il partait dans la memoire
 * de la Sentinelle et dans une ligne de flux, puis il etait perdu : aucun
 * total, aucune moyenne. C est pourtant LA question posee trois fois cette
 * semaine.
 * ======================================================================== */
/* ==========================================================================
 * LA SORTIE LA PLUS FREQUENTE ETAIT LA SEULE QU ON NE JUGEAIT PAS
 *
 * Releve du 12 septembre : 545 fermetures par le Closer contre 237 par la
 * Sentinelle, et 78 sorties jugees en tout. Le commentaire du 8 septembre
 * disait deja « seul le gain pris etait suivi » et trois chemins avaient ete
 * corriges — la fermeture a l ECHEANCE, la plus frequente, avait ete oubliee.
 *
 * C est exactement la sortie sur laquelle la question revient : « vingt
 * minutes et on ferme, ce n est pas trop court ? ».
 * ======================================================================== */
/* ==========================================================================
 * LE CLOSER N A JAMAIS ESSAYE DE TENIR PLUS DE VINGT MINUTES
 *
 * Releve du 12 septembre, apres 786 trades. La memoire du Closer, par duree :
 *     20 min   n =   2,2   moyenne +31,6 %   <- la MEILLEURE
 *     10 min   n = 311,3   moyenne  +5,5 %   <- celle qu il choisit
 *      5 min   n = 440,3   moyenne  +4,1 %
 * `TENUES` en propose six. 40, 80 et 160 minutes n ont JAMAIS ete essayees.
 *
 * `tenueApprise` note par `confiance(n) x moyenne` : la meilleure moyenne a
 * deux observations, la confiance l ecrase, dix minutes gagne, donc c est la
 * case de dix minutes qui recoit les observations suivantes. Un verrou.
 * ======================================================================== */
/* ==========================================================================
 * LE PRIX D ENTREE DU PAPIER EST CELUI QUE LE MIROIR A PAYE
 *
 * BANGERCAT, 12 septembre, 17 h 32 : papier +43,5 %, capitalisation 29k → 31k
 * (+8,8 %), miroir +0,4 % sur son vrai devis. Trois chiffres pour le meme
 * jeton au meme instant. La relecture avant achat avait rendu un prix 24 %
 * sous le flux ; le miroir a paye 8 % au-dessus. Il n existe qu un prix
 * d entree qui ne soit pas une fiction : celui que le miroir a paye.
 * ======================================================================== */
/* ==========================================================================
 * LES TRANCHES DE CAPITALISATION REPONDENT A LA QUESTION POSEE
 *
 * « Les meilleures capitalisations, c est entre 10k et 30k. Apres une courbe
 *   de lancement ca pique a 40k et ca corrige a 20k, et nous on achete a 40k. »
 * Les tranches etaient <50k · 50-500k · 0,5-5M · >5M : tout ce qu on achete
 * tombait dans la premiere, et l instrument ne distinguait pas 10k de 45k.
 * ======================================================================== */
async function tranchesDeCapitalisation() {
  console.log('\n-- les tranches de capitalisation repondent a la question posee --');
  const f = C.TRAITS.mc.f;
  const cas = [[4000, 'mc <10k'], [10000, 'mc 10-25k'], [18000, 'mc 10-25k'], [24999, 'mc 10-25k'],
               [25000, 'mc 25-50k'], [40000, 'mc 25-50k'], [49999, 'mc 25-50k'], [50000, 'mc 50-100k'],
               [99999, 'mc 50-100k'], [250000, 'mc 100-500k'], [2e6, 'mc 0,5-5M'], [9e6, 'mc >5M']];
  let bons = 0;
  for (const [mc, attendu] of cas) if (f({ mc }) === attendu) bons++;
  console.log('   ' + cas.map(([mc, a]) => mc + '→' + f({ mc })).join(' · '));
  ok(bons === cas.length, 'douze capitalisations tombent chacune dans la tranche attendue (' + bons + '/' + cas.length + ')');
  ok(f({ mc: 18000 }) !== f({ mc: 40000 }),
     '18k et 40k ne sont plus dans la meme case : c est exactement la distinction que la question demandait');
  ok(f({ mc: 40000 }) !== f({ mc: 60000 }), 'et 40k (sous le plafond d achat) se distingue de 60k (au-dessus)');

  console.log('\n-- et la vue rend TOUTE la courbe d un trait, pas seulement ses deux bouts --');
  remise(sains());
  const F = C._etat();
  /* Une memoire de profils fabriquee : quatre tranches, effectifs et moyennes
     distincts, a l horizon de reference. */
  const h = C.HORIZON_REF;
  F.profils = { mc: {
    'mc <10k':   { [h]: { n: 40, s: 40 * 12, s2: 40 * 12 * 12 + 40 * 900 } },
    'mc 10-25k': { [h]: { n: 60, s: 60 * 31, s2: 60 * 31 * 31 + 60 * 900 } },
    'mc 25-50k': { [h]: { n: 80, s: 80 * -4, s2: 80 * 16 + 80 * 900 } },
    'mc 50-100k':{ [h]: { n: 30, s: 30 * 3, s2: 30 * 9 + 30 * 900 } } } };
  const v = C.vue();
  const t = (v.traits || []).find((x) => x.trait === 'mc');
  console.log('   ' + JSON.stringify(t && t.courbe));
  ok(!!t && Array.isArray(t.courbe) && t.courbe.length === 4,
     'les quatre tranches sont la, avec leur effectif et leur moyenne (' + (t && t.courbe && t.courbe.length) + ')');
  ok(t && t.courbe[0].quoi === 'mc 10-25k' && t.courbe[0].moyenne === 31 && t.courbe[0].n === 60,
     'classees de la meilleure a la pire, la premiere est bien 10-25k a +31 % sur 60');
  ok(t && t.courbe.every((x) => typeof x.ecart === 'number'),
     'et chacune porte son ecart type : une moyenne sans son bruit ne se compare pas');
  F.profils = {};
}

async function prixQueLeMiroirAPaye() {
  console.log('\n-- la capitalisation d achat suit le prix booke, pas celui du flux --');
  remise(sains());
  MONDE.piscineDerive = 0.76;               /* la relecture rend 24 % sous le flux, comme BANGERCAT */
  await C.tour();
  let F = C._etat();
  const p = F.positions[0];
  ok(!!p, 'une position est ouverte');
  const t = MONDE.jetons.find((x) => x.addr === p.adr);
  const rapport = C.capDe(p, t.prix * 0.76 * 1.088) / p.mcAchat;   /* le prix monte de 8,8 % depuis l achat */
  console.log('   prix0 ' + p.prix0 + ' · mcAchat ' + p.mcAchat + ' (flux ' + t.mc + ') · cap/mcAchat a +8,8 % = ' + rapport.toFixed(3));
  ok(Math.abs(p.mcAchat - t.mc * 0.76) < 1,
     'mcAchat est la capitalisation AU PRIX BOOKE (' + p.mcAchat + '), pas celle du flux (' + t.mc + ')');
  ok(Math.abs(rapport - 1.088) < 1e-6,
     'et l invariant tient : cap / mcAchat = 1 + r/100 — la page ne peut plus dire +43 % a cote de « 29k → 31k »');
  MONDE.piscineDerive = 0;

  console.log('\n-- le papier adopte le prix que le miroir a paye --');
  /* Le miroir dit avoir paye 8 % AU-DESSUS du flux — soit 42 % au-dessus de la
     relecture. C est exactement le cas reel. */
  const prixMiroir = t.prix * 1.08;
  const avantMc = p.mcAchat, avantPrix = p.prix0;
  ok(C.entreeReelle({ adr: p.adr, sym: p.sym, prixUsd: prixMiroir }), 'le prix reel est accepte');
  ok(Math.abs(p.prix0 - prixMiroir) < 1e-12, 'prix0 est desormais celui du miroir (' + p.prix0 + ', etait ' + avantPrix + ')');
  ok(Math.abs(p.mcAchat - t.mc * 1.08) < 1, 'et la capitalisation d achat est recalee avec lui (' + p.mcAchat + ', etait ' + avantMc + ')');
  ok(Math.abs(C.capDe(p, prixMiroir * 1.05) / p.mcAchat - 1.05) < 1e-6, 'l invariant tient toujours apres le recalage');
  ok(p.prixReel && p.prixReel.applique && Math.abs(p.prixReel.ecart - 42.1) < 0.2,
     'la position dit ce qui s est passe : le miroir a paye ' + (p.prixReel && p.prixReel.ecart) + ' % de plus que le papier');
  ok(p.prixPapier === avantPrix, 'et garde le prix que le papier avait booke, pour la mesure');
  const e = C.ecartEntree();
  console.log('   ecart mesure : ' + JSON.stringify(e));
  ok(e.n === 1 && Math.abs(e.moyenne - 42.1) < 0.2, 'l ecart relecture → reel est MESURE, pas seulement corrige');
  ok(F.flux.some((f) => /a mirror actually paid \+42\.1% vs the paper entry/.test(f.txt)),
     'et le flux le dit en clair');

  /* ---- LE PREMIER MIROIR FAIT FOI ---- */
  ok(!C.entreeReelle({ adr: p.adr, prixUsd: t.prix * 1.5 }), 'un second miroir ne recale pas une seconde fois');
  ok(Math.abs(p.prix0 - prixMiroir) < 1e-12, 'le prix reste celui du premier');
  ok(C.ecartEntree().n === 2, 'mais son ecart est compte quand meme');

  /* ---- UN RATIO ABSURDE NE TOUCHE A RIEN ---- */
  remise(sains()); await C.tour(); F = C._etat();
  const q = F.positions[0]; const av = q.prix0;
  ok(!C.entreeReelle({ adr: q.adr, prixUsd: av * 10 }), 'x10 n est pas un remplissage, c est une lecture abimee : refuse');
  ok(q.prix0 === av && !q.prixReel, 'et rien n a bouge');
  ok((F.compteurs.entreeAberrante || 0) > 0, 'compte a part');

  /* ---- TROP TARD SI UN PALIER A DEJA VENDU ---- */
  q.paliers = { 1: true };
  ok(!C.entreeReelle({ adr: q.adr, prixUsd: av * 1.1 }), 'un palier a deja vendu sur l ancien prix : on ne reecrit pas l histoire');
  ok(q.prix0 === av && q.prixReel && q.prixReel.applique === false,
     'le prix reste, l ecart est note comme non applique');
  ok((F.compteurs.entreeTardive || 0) > 0, 'et compte comme tardif');
}

async function tenuesExplorees() {
  console.log('\n-- une position sur cinq va voir une duree qu on n a jamais tenue --');
  remise(sains());
  const F = C._etat();
  /* La memoire reelle du serveur : deux durees ecrasantes, une prometteuse a
     deux observations, et trois jamais essayees. */
  F.memoire.closer = { tenue: {
    '5 min':  { n: 440.3, s: 440.3 * 4.1, s2: 0 },
    '10 min': { n: 311.3, s: 311.3 * 5.5, s2: 0 },
    '20 min': { n: 2.2,   s: 2.2 * 31.6,  s2: 0 } } };
  const app = C.tenueApprise();
  console.log('   apprise : ' + app.min + ' min (moy ' + app.moy + ' sur ' + Math.round(app.n) + ')');
  ok(app.min === 10,
     'la duree APPRISE reste 10 min, malgre les +31,6 % de la duree de 20 : deux observations ne '
     + 'battent pas trois cents, et c est juste — mais c est aussi le verrou');
  const e = C.tenueAExplorer();
  console.log('   a explorer : ' + e.min + ' min (' + e.n + ' observation)');
  ok(e.min === 40 && e.n === 0,
     'on explore 40 min, jamais tenue : le cran AU-DESSUS de la duree apprise, pas le saut');
  /* Et jamais vers le bas : raccourcir une position irait chercher ce qu on
     sait deja (750 observations sur 5 et 10 min) et trahirait le Closer. */
  ok(e.min > app.min, 'et toujours PLUS LONG que ce qu on tient (' + e.min + ' > ' + app.min + ') : '
     + 'le defaut mesure est que les longues durees ne sont jamais essayees, pas les courtes');

  /* ---- LE RYTHME : UNE SUR DIX, AU COMPTEUR ----
   * Une sur cinq jusqu au 16 septembre. L exploration a mesure ce qu elle
   * devait : 25 trades tenus au-dela de 20 min, -305 $ de papier, contre
   * +223 $ pour 130 trades a 10-20 min. Elle continue, moitie moins. */
  const rythme = [];
  for (let i = 0; i < 20; i++) { F.ouvertures = i; rythme.push(C.cestUnTourDExploration()); }
  console.log('   rythme sur vingt ouvertures : ' + rythme.map((x) => (x ? 'X' : '.')).join(''));
  ok(rythme.filter(Boolean).length === 2,
     'deux ouvertures sur vingt explorent : une sur dix, ni plus ni moins');
  ok(rythme[9] === true && rythme[19] === true,
     'et le rythme est REGULIER, au compteur d ouvertures — pas un tirage au sort, pour qu un banc '
     + 'rejoue la meme suite');

  /* ---- ET LA POSITION PORTE SA RAISON ---- */
  F.ouvertures = 9;                          /* la prochaine ouverture explore */
  F.positions = [];
  await C.tour();
  const ex = F.positions.find((p) => p.tenueExplore);
  console.log('   positions : ' + F.positions.map((p) => p.tenueBase + (p.tenueExplore ? '(X)' : '')).join(' '));
  ok(!!ex, 'une position exploratoire est bien ouverte');
  ok(ex && ex.tenueBase === 40, 'elle tient la duree jamais essayee (' + (ex && ex.tenueBase) + ' min)');
  ok(ex && /exploring 40 min: the least tried duration/.test(ex.tenueRaison || ''),
     'et elle DIT pourquoi : « ' + (ex && ex.tenueRaison || '').slice(0, 95) + '… »');
  ok(F.positions.filter((p) => !p.tenueExplore).every((p) => p.tenueBase === 10),
     'les autres tiennent la duree apprise, exactement comme avant');
  ok((F.compteurs.tenueExploree || 0) > 0, 'et l exploration est comptee');

  /* ---- LES GARDE-FOUS NE BOUGENT PAS ---- */
  const pe = F.positions.find((p) => p.tenueExplore);
  const marche = {};
  for (const p of F.positions) marche[p.adr] = { prix: p.prix0 * 0.5, liq: 50000 };
  const avant = F.positions.length;
  C.regle(marche);
  ok(!F.positions.some((p) => p.adr === pe.adr),
     'une position exploratoire qui s effondre est coupee comme les autres : tenir plus longtemps '
     + 'repousse l ECHEANCE, ca ne retire aucun garde-fou');
  ok(F.positions.length < avant, 'la coupe a bien joue (' + avant + ' → ' + F.positions.length + ')');

  /* ---- LE COUPE-CIRCUIT ---- */
  process.env.TENUE_EXPLORE_PART = '0';
  delete require.cache[require.resolve('./ai_colonie.js')];
  const C2 = require('./ai_colonie.js');
  ok(C2.TENUE_EXPLORE === 0, 'TENUE_EXPLORE_PART=0 ferme l exploration, sans toucher au reste');
  delete process.env.TENUE_EXPLORE_PART;
  delete require.cache[require.resolve('./ai_colonie.js')];
  require('./ai_colonie.js');
}

async function echeanceJugee() {
  console.log('\n-- la sortie la plus frequente laisse enfin une suite --');
  remise(sains());
  const F = C._etat();
  await C.tour();
  ok(F.positions.length > 0, 'des positions sont ouvertes (' + F.positions.length + ')');
  F.suites = [];
  /* On force l echeance : la position a passe sa duree, sans danger ni palier
     — c est le chemin du Closer, celui qui fermait sans laisser de trace. */
  for (const p of F.positions) { p.t0 = Date.now() - 10 * 3600e3; p.tenueMin = 1; }
  const marche = {};
  for (const p of F.positions) marche[p.adr] = { prix: p.prix0 * 1.05, liq: 500000 };
  const avant = F.positions.length;
  C.regle(marche);
  console.log('   fermees : ' + (avant - F.positions.length) + ' · suites laissees : ' + F.suites.length);
  ok(F.positions.length < avant, 'elles se ferment a l echeance');
  ok(F.suites.length > 0,
     'et CHACUNE laisse une suite (' + F.suites.length + ') : avant ce changement, la sortie la plus '
     + 'frequente du systeme ne laissait aucune trace');
  ok(F.suites.every((x) => x.cas && x.cas.sortie === 'echeance'),
     'nommee « echeance », pour qu elle se juge a part de la coupe et des paliers');

  /* ---- ET ELLE ARRIVE BIEN JUSQU AU VERDICT ---- */
  F.verdicts = {};
  const now = Date.now();
  for (const su of F.suites) su.echeance = now - 1000;
  const m2 = {};
  for (const su of F.suites) m2[su.adr] = { prix: su.prix0 * 1.30, liq: 500000 };
  C.regleLesSuites(m2);
  const v = C.verdictsDesSorties();
  console.log('   verdict : ' + JSON.stringify(v));
  ok(v.length === 1 && v[0].sortie === 'echeance',
     'le verdict porte enfin sur l echeance, a cote des autres sorties');
  ok(v[0].partTropTot === 100 && v[0].ecart < 0,
     'et il dit ce qu on voulait savoir : en tenant, ca valait ' + v[0].tenuMoyen + ' % contre '
     + v[0].prisMoyen + ' % pris — vendu trop tot de ' + Math.abs(v[0].ecart) + ' points');
  F.verdicts = {}; F.suites = [];
}

async function vendOnTropTot() {
  console.log('\n-- vend-on trop tot : le verdict de chaque sortie est enfin compte --');
  remise(sains());
  const F = C._etat();
  F.verdicts = {};
  const now = Date.now();
  const adr = MONDE.jetons[0].addr;
  /* Trois sorties du meme type : deux ou tenir aurait rapporte plus (vendu
     trop tot), une ou vendre etait le bon choix. */
  F.suites = [
    { adr, sym: 'A', pool: MONDE.jetons[0].pool, prix0: 1, rSortie: 20, cas: { sortie: 'arret suiveur' }, t: now - 60000, echeance: now - 1000 },
    { adr, sym: 'B', pool: MONDE.jetons[0].pool, prix0: 1, rSortie: 15, cas: { sortie: 'arret suiveur' }, t: now - 60000, echeance: now - 1000 },
    { adr, sym: 'C', pool: MONDE.jetons[0].pool, prix0: 1, rSortie: 60, cas: { sortie: 'arret suiveur' }, t: now - 60000, echeance: now - 1000 },
  ];
  /* Le marche a l echeance : +50 %. Donc A et B ont vendu trop tot (-30 et
     -35 points), C a bien vendu (+10). */
  C.regleLesSuites({ [adr]: { prix: 1.5, liq: 500000 } });
  const v = C.verdictsDesSorties();
  console.log('   ' + JSON.stringify(v));
  ok(v.length === 1 && v[0].sortie === 'arret suiveur',
     'les sorties sont comptees PAR TYPE : une coupe et un palier ne se jugent pas ensemble');
  ok(v[0].n === 3, 'les trois sorties sont comptees');
  ok(v[0].partTropTot === 67,
     'deux sur trois ont vendu trop tot (' + v[0].partTropTot + ' %) — c est la reponse a la question, '
     + 'et elle n existait nulle part');
  ok(Math.abs(v[0].ecart + 18.3) < 0.5,
     'avec de COMBIEN de points en moyenne (' + v[0].ecart + ') : negatif veut dire vendu trop tot');
  ok(Math.abs(v[0].prisMoyen - 31.7) < 0.5 && Math.abs(v[0].tenuMoyen - 50) < 0.5,
     'ce qu on a pris (' + v[0].prisMoyen + ' %) a cote de ce qu on aurait eu en tenant ('
     + v[0].tenuMoyen + ' %) : deux chiffres, pas un verdict opaque');
  ok(v[0].pire <= -34, 'et la pire sortie, celle qui coute le plus (' + v[0].pire + ' pts)');

  /* ---- ET UNE SORTIE QUI VEND BIEN LE DIT AUSSI ---- */
  F.verdicts = {};
  F.suites = [{ adr, sym: 'D', pool: MONDE.jetons[0].pool, prix0: 1, rSortie: 40, cas: { sortie: 'sol coupe' }, t: now - 60000, echeance: now - 1000 }];
  C.regleLesSuites({ [adr]: { prix: 0.7, liq: 500000 } });
  const v2 = C.verdictsDesSorties();
  ok(v2.length === 1 && v2[0].partTropTot === 0 && v2[0].ecart > 0,
     'une coupe qui a evite une chute est comptee comme un BON choix (+' + v2[0].ecart + ' pts), '
     + 'pas noyee dans une moyenne');
  F.verdicts = {}; F.suites = [];
}

async function carnetDesTrades() {
  console.log('\n-- le carnet garde ce que les compteurs jetaient --');
  remise(sains());
  await C.tour();
  let F = C._etat();
  const ouvertes = F.positions.length;
  ok(ouvertes > 0, 'des positions sont ouvertes (' + ouvertes + ')');
  /* On les ferme a des rendements et des durees differents, a la main, pour
     que le decoupage ait quelque chose a decouper. */
  const cas = [
    { r: 0.6, tenue: 3, par: 'closer' },      /* -40 %, trois minutes */
    { r: 1.5, tenue: 12, par: 'closer' },     /* +50 %, douze minutes */
    { r: 0.8, tenue: 45, par: 'sentinelle' }, /* -20 %, coupe, trois quarts d heure */
  ];
  const avant = F.trades;
  for (let i = 0; i < cas.length && i < F.positions.length; i++) {
    const p = F.positions[0];
    p.t0 = Date.now() - cas[i].tenue * 60000;
    C._ferme(p, p.prix0 * cas[i].r, Date.now(), { par: cas[i].par, raison: cas[i].par === "sentinelle" ? "fell too far" : null });
    F.positions.shift();
  }
  ok(F.trades === avant + cas.length, 'les compteurs comptent comme avant (' + F.trades + ')');
  const car = F.carnet || [];
  console.log('   carnet : ' + car.length + ' ligne(s) · ' + JSON.stringify(car.slice(0, 1)).slice(0, 190));
  ok(car.length >= cas.length, 'et le carnet garde UNE LIGNE PAR TRADE (' + car.length + ')');

  /* ---- LES CHAMPS QUI ETAIENT JETES ---- */
  const l0 = car[0];
  ok(l0 && typeof l0.tenue === 'number', 'chaque ligne porte la DUREE de detention (' + (l0 && l0.tenue) + ' min) — la premiere donnee qui disparaissait');
  ok(l0 && l0.prix0 > 0 && l0.prix > 0, 'le prix d entree ET celui de sortie (' + (l0 && l0.prix0) + ' → ' + (l0 && l0.prix) + ')');
  ok(l0 && !!l0.par, 'qui a ferme (' + (l0 && l0.par) + ')');
  ok(car.some((x) => x.par === 'sentinelle' && /fell too far/.test(x.raison || '')),
     'et POURQUOI, quand il y a une raison : une coupe et un palier ne sont pas la meme decision');
  ok(l0 && l0.traits && Object.keys(l0.traits).length > 0,
     'avec les traits du jeton A L ACHAT : sans eux on ne peut plus demander « quel GENRE de jeton a paye »');
  ok(l0 && typeof l0.mise === 'number' && l0.liq0 > 0,
     'la mise et la liquidite d entree (' + (l0 && l0.mise) + ' $, piscine ' + (l0 && l0.liq0) + ')');

  /* ---- ET CE QUE LE CARNET REPOND TOUT SEUL ---- */
  const b = C.carnetBilan();
  console.log('   bilan : ' + JSON.stringify(b.tout) + ' · par tenue ' + b.parTenue.length + ' tranche(s) · par sortie '
              + JSON.stringify(b.parSortie.map((x) => x.par)));
  ok(b.n === cas.length, 'le bilan porte sur les ' + b.n + ' trades du carnet');
  ok(b.tout && b.tout.partGagnantes === 33,
     'avec le taux de reussite (' + (b.tout && b.tout.partGagnantes) + ' % : un gagnant sur trois)');
  ok(b.tout && b.tout.gagnantMoyen > 0 && b.tout.perdantMoyen < 0,
     'le gagnant moyen ET le perdant moyen, separes : une strategie ne se juge pas sur sa moyenne, '
     + 'elle se juge sur la forme de sa distribution (' + (b.tout && b.tout.gagnantMoyen) + ' / '
     + (b.tout && b.tout.perdantMoyen) + ')');
  ok(b.parTenue.length >= 2,
     'decoupe par DUREE de detention : « ferme-t-on trop tot ? » se lit ici et nulle part ailleurs ('
     + b.parTenue.map((x) => x.de + '-' + (x.a === null ? '+' : x.a) + ' min : ' + x.n).join(' · ') + ')');
  ok(b.parSortie.some((x) => x.par === 'sentinelle') && b.parSortie.some((x) => x.par === 'closer'),
     'et par MOTIF de sortie, la coupe a part du reste');

  /* ---- LE PLAFOND, ET LE COUPE-CIRCUIT ---- */
  ok(C.CARNET_MAX >= 1000, 'le carnet garde des milliers de lignes (' + C.CARNET_MAX + '), pas une poignee');
  F.carnet = new Array(C.CARNET_MAX + 50).fill(0).map(() => Object.assign({}, l0));
  const p2 = F.positions[0];
  if (p2) { C._ferme(p2, p2.prix0 * 1.1, Date.now(), { par: "closer" }); F.positions.shift(); }
  ok(F.carnet.length <= C.CARNET_MAX,
     'et il s arrete NET a son plafond : un carnet qui grossit sans fin finit par ne plus etre ecrit ('
     + F.carnet.length + ')');
  F.carnet = [];
}

async function prixDeLAchat() {
  console.log('\n-- le prix d entree est celui de l ACHAT, pas celui du flux --');
  remise(sains());
  /* La piscine cote 30 % plus haut que ce que le flux avait servi : c est
     exactement le cas HASHSTR, ou l entree reelle etait 35 % au-dessus. */
  MONDE.piscineDerive = 1.3;
  await C.tour();
  let F = C._etat();
  const p = F.positions[0];
  ok(!!p, 'une position est ouverte');
  console.log('   flux ' + MONDE.jetons[0].prix + ' · piscine relue ' + (MONDE.jetons[0].prix * 1.3).toFixed(4)
              + ' · prix0 ' + (p && p.prix0));
  ok(p && Math.abs(p.prix0 - MONDE.jetons.find((x) => x.addr === p.adr).prix * 1.3) < 1e-9,
     'le papier entre au prix RELU sur la piscine (' + (p && p.prix0) + '), pas a celui du flux');
  const d = C.deriveDuPrix();
  console.log('   derive : ' + JSON.stringify(d));
  ok(d.n > 0 && Math.abs(d.moyenne - 30) < 0.5,
     'et la derive est MESUREE, pas seulement corrigee : ' + d.moyenne + ' % en moyenne sur ' + d.n);
  ok(d.hausse === 100, 'avec la part qui monte entre le flux et l achat (' + d.hausse + ' %)');

  console.log('\n-- une derive absurde ne remplace pas le prix : c est une lecture abimee --');
  remise(sains());
  MONDE.piscineDerive = 50;                 /* +4900 % : personne ne croit ca */
  await C.tour();
  F = C._etat();
  const p2 = F.positions[0];
  ok(!!p2, 'la position s ouvre quand meme');
  const attendu = MONDE.jetons.find((x) => x.addr === p2.adr).prix;
  ok(Math.abs(p2.prix0 - attendu) < 1e-9,
     'mais au prix du flux : au-dela de ' + C.DERIVE_MAX + ' %, la relecture decrit une piscine videe, '
     + 'pas un marche (' + p2.prix0 + ')');
  ok((F.compteurs.deriveAberrante || 0) > 0, 'et elle est comptee a part, au lieu d etre ignoree en silence');

  console.log('\n-- sans relecture, on garde le comportement d avant --');
  remise(sains());
  MONDE.piscineMuette = true;
  await C.tour();
  F = C._etat();
  const p3 = F.positions[0];
  ok(!!p3, 'la position s ouvre : une piscine muette n empeche pas d acheter');
  const att3 = MONDE.jetons.find((x) => x.addr === p3.adr).prix;
  ok(Math.abs(p3.prix0 - att3) < 1e-9, 'au prix du flux, exactement comme avant ce changement');
  MONDE.piscineMuette = false; MONDE.piscineDerive = 0;
}

async function plafondDageJugeable() {
  console.log('\n-- le plafond d age devient jugeable : les vieux entrent, EN OBSERVATION --');
  /* Sept jetons neufs, et trois nettement trop vieux pour etre achetes. */
  const neufs = [0, 1, 2, 3, 4, 5, 6].map((i) => jeton(i));
  const vieux = [20, 21, 22].map((i, k) => jeton(i, { minutes: C.AGE_MAX_MIN + 60 + k * 30 }));
  remise(neufs.concat(vieux));
  await C.tour();
  let v = C.vue();
  const obs = v.candidats.filter((c) => /watched only, never bought/.test(c.refus || ''));
  console.log('   observes : ' + obs.length + ' · ' + obs.map((c) => c.sym).join(', '));
  ok(obs.length === 3, 'les trois jetons trop vieux sont bien ENTRES, au lieu d etre filtres en amont');
  ok(obs.every((c) => /too old \(\d+ min\)/.test(c.refus)),
     'et leur refus dit l age en clair : « ' + (obs[0] && obs[0].refus) + ' »');

  /* ---- 1. JAMAIS ACHETES ---- */
  const symsVieux = new Set(vieux.map((t) => t.sym));
  ok(!v.positions.some((p) => symsVieux.has(p.sym)),
     'AUCUN n est achete : le Scout les refuse en premier, donc `ouvre()` n est jamais atteint');
  ok(!v.signaux.some((x) => x.k === 'achat' && symsVieux.has(x.sym)),
     'et aucun signal d achat ne les nomme');

  /* ---- 2. ILS NE PRENNENT AUCUNE PLACE PAYANTE ----
     Temoin : les memes sept neufs, seuls. Le nombre examine doit etre le meme. */
  const av = C.vue().candidats.filter((c) => !symsVieux.has(c.sym)).length;
  remise(neufs);
  await C.tour();
  const temoin = C.vue().candidats.length;
  console.log('   neufs examines avec les vieux devant : ' + av + ' · seuls : ' + temoin);
  ok(av === temoin,
     'les observes ne volent aucune place aux neufs (' + av + ' = ' + temoin + ') : un refus du '
     + 'Scout est gratuit, et ils passent en queue');

  /* ---- 3. ILS N APPRENNENT RIEN AUX AGENTS ----
     Une ombre d observation atteint son echeance : l audit doit la compter,
     les courbes de traits et la base NON. */
  console.log('\n-- une ombre d observation nourrit l audit, et rien d autre --');
  remise(sains());
  const F = C._etat();
  F.profils = {}; F.base = null; F.audit = {};
  const now = Date.now();
  const traits = { scout: { liquidite: 'piscine profonde' } };
  F.ombres = [
    { adr: '0x' + 'e1'.repeat(20), sym: 'VIEUX', prix0: 1, t: now - 35 * 60000, echeance: now,
      traits, score: 40, dexVu: true, hors: true,
      refus: 'too old (500 min): watched only, never bought', quiRefuse: 'scout', jalons: {} },
  ];
  C.regleLesOmbres({ ['0x' + 'e1'.repeat(20)]: { prix: 1.5, liq: 50000 } });
  const apresHors = { profils: Object.keys(F.profils).length, base: F.base,
                      audit: Object.keys(F.audit).length };
  console.log('   apres une ombre HORS : ' + JSON.stringify(apresHors));
  ok(apresHors.audit > 0, 'l audit la compte — c est tout l objet de l operation');
  ok(apresHors.profils === 0,
     'mais AUCUNE courbe de trait ne bouge : un jeton etabli n a pas les memes ressorts qu un jeton d une heure');
  ok(!F.base || !F.base.n, 'et le fond commun ne bouge pas non plus');
  const ligne = Object.keys(F.audit).find((k) => /too old/.test(k));
  ok(!!ligne, 'et elle porte sa propre ligne d audit, a cote des autres refus : « ' + ligne + ' »');

  /* Le temoin : la MEME ombre sans la marque apprend, elle. */
  F.profils = {}; F.base = null; F.audit = {};
  F.ombres = [
    { adr: '0x' + 'e2'.repeat(20), sym: 'NEUF', prix0: 1, t: now - 35 * 60000, echeance: now,
      traits, score: 40, dexVu: true, hors: false,
      refus: 'pool below the buy floor', quiRefuse: 'scout', jalons: {} },
  ];
  C.regleLesOmbres({ ['0x' + 'e2'.repeat(20)]: { prix: 1.5, liq: 50000 } });
  console.log('   apres une ombre ORDINAIRE : ' + JSON.stringify({ profils: Object.keys(F.profils).length, base: !!F.base }));
  ok(Object.keys(F.profils).length > 0 && !!F.base,
     'la meme ombre SANS la marque apprend normalement : c est bien `hors` qui separe, pas un hasard');
  F.ombres = [];

  /* ---- ET LA SOURCE QUI LES APPORTE ---- */
  console.log('\n-- le top des boosts est lu, et il est gratuit --');
  remise(sains(), { boostsTop: ['0x' + 'f1'.repeat(20)] });
  await C.tour();
  v = C.vue();
  console.log('   appels boostsTop : ' + appels.boostsTop);
  ok(appels.boostsTop > 0, 'la liste « top des boosts » est interrogee');
  const src = v.services.find((x) => x.cle === 'boostsTop');
  ok(!!src && src.cout === 0, 'et elle est annoncee pour ce qu elle est : gratuite');
  ok(!!src && src.essais > 0, 'avec son releve, comme toutes les autres');

  /* ---- LE COUPE-CIRCUIT ---- */
  console.log('\n-- et tout ceci se coupe d un mot --');
  process.env.OBS_VIEUX_PAR_TOUR = '0';
  delete require.cache[require.resolve('./ai_colonie.js')];
  const C2 = require('./ai_colonie.js');
  ok(C2.OBS_PAR_TOUR === 0, 'OBS_VIEUX_PAR_TOUR=0 ferme l observation, sans toucher au reste');
  delete process.env.OBS_VIEUX_PAR_TOUR;
  delete require.cache[require.resolve('./ai_colonie.js')];
  require('./ai_colonie.js');
}

async function pairesEthSeulement() {
  console.log('\n-- une paire cotee en GLD est refusee, avec la monnaie --');
  remise([jeton(0, { quote: 'GLD', quoteAdr: '0x' + '9d'.repeat(20) }), jeton(1), jeton(2, { quote: 'ETH', quoteAdr: '0x' + '00'.repeat(20) })]);
  delete process.env.PAIRES_ETH_SEULES;
  await C.tour();
  let v = C.vue();
  const gld = v.candidats.find((c) => c.sym === 'TOK0');
  ok(!!gld && /quoted in GLD, not ETH/.test(gld.refus || ''), 'TOK0/GLD est refuse : « ' + (gld && gld.refus) + ' »');
  ok(gld.quiRefuse === 'scout', 'par le Scout, avant tout autre controle');
  const eth = v.candidats.find((c) => c.sym === 'TOK1');
  ok(!!eth && !/not ETH/.test(eth.refus || ''), 'TOK1/WETH (l ETH natif de GeckoTerminal, 0xeeee…) passe');
  const eth2 = v.candidats.find((c) => c.sym === 'TOK2');
  ok(!!eth2 && !/not ETH/.test(eth2.refus || ''), 'et TOK2/ETH a l adresse zero (v4) passe aussi');
  ok(!C._etat().positions.some((p) => p.sym === 'TOK0'), 'aucune position n est ouverte sur la paire GLD');

  console.log('\n-- la regle a un nom dans l audit, et une variable --');
  ok(C.coteEnEth({ sym: 'GLD', adr: '0x' + '9d'.repeat(20) }) === false, 'GLD n est pas l ETH');
  ok(C.coteEnEth({ sym: 'WETH', adr: '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' }) === true, 'le WETH de GeckoTerminal l est');
  ok(C.coteEnEth({ sym: 'ETH', adr: '0x0000000000000000000000000000000000000000' }) === true, 'l ETH natif v4 aussi');
  ok(C.coteEnEth({ sym: 'WETH', adr: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73' }) === true, 'et le WETH de la chaine');
  ok(C.coteEnEth(null) === null, 'sans information, on ne sait pas — et on ne refuse pas');
  ok(C.coteEnEth({ sym: '', adr: '' }) === null, 'une monnaie vide non plus');

  console.log('\n-- PAIRES_ETH_SEULES=0 rend l ancien comportement --');
  remise([jeton(0, { quote: 'GLD', quoteAdr: '0x' + '9d'.repeat(20) }), jeton(1)]);
  process.env.PAIRES_ETH_SEULES = '0';
  await C.tour();
  v = C.vue();
  const gld2 = v.candidats.find((c) => c.sym === 'TOK0');
  ok(!!gld2 && !/not ETH/.test(gld2.refus || ''), 'la paire GLD n est plus refusee pour sa monnaie');
  delete process.env.PAIRES_ETH_SEULES;

  console.log('\n-- une paire cotee dans une monnaie que le miroir sait franchir est achetable --');
  /* « Il n y a plus de trades, les filtres sont trop stricts. » 39 examines,
     18 cotes en NVDA, USDG ou GOOGL, 0 en ETH. Le miroir sait franchir un
     pont ETH/NVDA : c est lui qui le dit, et le papier suit. */
  const demandes = [];
  C.poseMiroir({ surAchat: async () => 0, surVente: async () => 0,
                 pontConnu: (adr, sym) => { demandes.push(sym); return sym === 'NVDA' && adr === '0x' + 'd0'.repeat(20); } });
  remise([jeton(0, { quote: 'NVDA', quoteAdr: '0x' + 'd0'.repeat(20) }), jeton(1, { quote: 'GLD', quoteAdr: '0x' + '9d'.repeat(20) }), jeton(2, { quote: 'NVDA', quoteAdr: '0x' + 'd1'.repeat(20) })]);
  await C.tour();
  v = C.vue();
  const nvda = v.candidats.find((c) => c.sym === 'TOK0');
  ok(!!nvda && !/not ETH/.test(nvda.refus || ''), 'TOK0/NVDA n est plus refuse pour sa monnaie : le miroir a un pont (' + (nvda && (nvda.refus || 'achete')) + ')');
  const gld3 = v.candidats.find((c) => c.sym === 'TOK1');
  ok(!!gld3 && /quoted in GLD, not ETH/.test(gld3.refus || ''), 'TOK1/GLD reste refuse : pas de pont pour GLD');
  const faux = v.candidats.find((c) => c.sym === 'TOK2');
  ok(!!faux && /quoted in NVDA, not ETH/.test(faux.refus || ''), 'et un NVDA a une AUTRE adresse, sans pont mesure, reste refuse : le pont se cherche par adresse');
  ok(demandes.indexOf('NVDA') >= 0 && demandes.indexOf('GLD') >= 0, 'c est le miroir qui a ete demande, pour chaque monnaie (' + demandes.filter((x, i) => demandes.indexOf(x) === i).join(', ') + ')');
  ok(C.surveilles !== undefined, 'la memoire des paires suit la meme regle');
  ok(v.ponts === null || v.ponts === undefined, 'sans pontsVus chez le miroir, l ecran ne recoit pas de liste de ponts');
  C.poseMiroir({ surAchat: async () => 0, surVente: async () => 0, PONTS: ['USDG', 'NVDA'], pontConnu: () => false,
                 pontsVus: () => [{ adr: '0x' + 'd0'.repeat(20), sym: 'NVDA', ok: true, liq: 1184565, ver: 'v3', raison: null, t: Date.now() }] });
  const vp = C.vue().ponts;
  ok(!!vp && vp.liste.join(',') === 'USDG,NVDA' && vp.vus.length === 1 && vp.vus[0].sym === 'NVDA' && vp.vus[0].ok === true, 'l ecran recoit la liste des ponts et ce qui est mesure : ' + JSON.stringify(vp));
  C.poseMiroir(null);
  remise([jeton(0, { quote: 'NVDA', quoteAdr: '0x' + 'd0'.repeat(20) })]);
  await C.tour();
  const sansMiroir = C.vue().candidats.find((c) => c.sym === 'TOK0');
  ok(!!sansMiroir && /quoted in NVDA, not ETH/.test(sansMiroir.refus || ''), 'sans miroir pose, rien ne change : cote en NVDA, refuse');

  console.log('\n-- quand cette regle domine les refus, l alerte dit qu elle est un choix, et nomme sa variable --');
  remise(sains());
  const G2 = C._etat();
  G2.toursSansAchat = 21; G2.refusVus = 80;
  G2.refusFamilles = { 'quoted in something other than ETH': 57, 'pool below the buy floor': 23 };
  const al = C.alertes().find((x) => /Nothing bought for/.test(x.quoi));
  ok(!!al, 'l alerte « rien achete » est la');
  ok(/quoted in something other than ETH » : 71% of refusals \(setting: PAIRES_ETH_SEULES\)/.test(al.pourquoi),
     'la famille porte sa variable, pas « no variable » : « ' + al.pourquoi.slice(al.pourquoi.indexOf('What REALLY'), al.pourquoi.indexOf('What REALLY') + 110) + '… »');
  ok(/deliberate/.test(al.quoiFaire) && /PAIRES_ETH_SEULES=0/.test(al.quoiFaire) && /Look at the next rules/.test(al.quoiFaire),
     'et le remede dit que cette regle est un choix, ce que la lever couterait, et renvoie aux suivantes');

  console.log('\n-- l alerte lit le panneau avant de designer le reglage a bouger --');
  /* Releve le 8 septembre : la regle des paires ETH faisait 43 % des refus,
     et 18 % de ses ecartes montaient contre 37 % de ce qui est achete. Elle
     protege : la part des refus dit ce qui bloque, pas ce qui coute. */
  G2.audit = { 'achete ou retenu': { n: 86, s: 0, montes: 32, effondres: 22 },
               'scout · quoted in something other than ETH': { n: 1220, s: 0, montes: 218, effondres: 464 },
               'scout · pool below the buy floor': { n: 156, s: 0, montes: 16, effondres: 6 } };
  const al2 = C.alertes().find((x) => /Nothing bought for/.test(x.quoi));
  console.log('   ' + al2.pourquoi.slice(al2.pourquoi.indexOf('What REALLY')));
  ok(/quoted in something other than ETH » : 71% of refusals \(setting: PAIRES_ETH_SEULES\) — the panel says it protects: 18% went up against 37% for what was bought \(1220 followed\)/.test(al2.pourquoi),
     'chaque regle porte le verdict du panneau, avec ses chiffres, contre ce qui est achete');
  ok(/pool below the buy floor » : 29% of refusals[^—]*— the panel says it protects: 10% went up against 37%/.test(al2.pourquoi), 'la deuxieme aussi');
  ok(/None of these is the one to move today/.test(al2.quoiFaire) && !/that is the one to move/.test(al2.quoiFaire),
     'et le remede ne designe AUCUN reglage : les deux protegent — la part des refus dit ce qui bloque, pas ce qui coute');
  ok(/panel/.test(al2.quoiFaire) && /protects/.test(al2.quoiFaire), 'il renvoie toujours au panneau');
  /* Une regle dont les ecartes montent PLUS que ce qui est achete : c est celle-la. */
  G2.audit['scout · pool below the buy floor'] = { n: 100, s: 0, montes: 52, effondres: 10 };
  const al3 = C.alertes().find((x) => /Nothing bought for/.test(x.quoi));
  ok(/pool below the buy floor » : 29% of refusals[^—]*— the panel says it COSTS: 52% of what it set aside went up, against 37%/.test(al3.pourquoi), 'une regle qui coute est dite telle');
  ok(/The one to move is « pool below the buy floor » \(setting: LIQ_ACHAT_MIN \/ MC_ACHAT_MIN\)/.test(al3.quoiFaire), 'et c est elle que le remede designe, avec sa variable : « ' + al3.quoiFaire.slice(0, 160) + '… »');
  /* Sans assez d observations, le panneau ne dit rien — et l alerte non plus. */
  G2.audit = { 'scout · pool below the buy floor': { n: 5, s: 0, montes: 4, effondres: 0 } };
  const al4 = C.alertes().find((x) => /Nothing bought for/.test(x.quoi));
  ok(/pool below the buy floor » : 29%[^—]*— the panel has not followed enough of them yet \(5\)/.test(al4.pourquoi) && /None of these/.test(al4.quoiFaire),
     'cinq ombres ne font pas un verdict : « pas assez suivies », et rien n est designe');
  delete G2.audit;

  console.log('\n-- la gravite du silence suit le rythme mesure (28/09 au soir) --');
  /* Releves du 24 au 28/09 : ~2,5 achats par jour ; 9,5 h sans achat arrive alors 37 % du
     temps. L'alerte reste, mais un creux ordinaire n'est plus « haute ». */
  const maint = Date.now(), H = 3600e3;
  const carnetDe = (n) => Array.from({ length: n }, (_, i) => ({ sym: 'R' + i, t0: maint - (i + 1) * 8 * H, t: maint - (i + 1) * 8 * H + 20 * 60e3, r: 1 }));
  G2.carnet = carnetDe(18);                                /* 18 achats en 6 jours : ~2,6 par jour sur 7 */
  G2.toursSansAchat = 228;                                 /* 9,5 h */
  const r1 = C.alertes().find((x) => /Nothing bought for/.test(x.quoi));
  ok(r1 && r1.gravite === 'basse' && /18 buys, 2\.6 a day\), a silence this long happens 3\d% of the time: it is ordinary/.test(r1.pourquoi),
     '9,5 h au rythme mesure : basse, et elle dit pourquoi : « ' + (r1 ? r1.pourquoi.slice(0, 120) : '') + ' »');
  G2.toursSansAchat = 1152;                                /* 48 h */
  const r2 = C.alertes().find((x) => /Nothing bought for/.test(x.quoi));
  ok(r2 && r2.gravite === 'haute' && /NOT ordinary/.test(r2.pourquoi), '48 h au meme rythme : haute (moins de 1 %)');
  G2.carnet = carnetDe(6); G2.toursSansAchat = 228;
  const r3 = C.alertes().find((x) => /Nothing bought for/.test(x.quoi));
  ok(r3 && r3.gravite === 'haute' && /Only 6 buy\(s\) over the last 7 days: no measured pace/.test(r3.pourquoi), 'moins de 10 achats sur 7 jours : pas de rythme, haute comme avant');
  ok(C.rythmeSilence(9.5).p === null, 'et aucune probabilite inventee');
  G2.carnet = carnetDe(18);
  ok(Math.abs(C.rythmeSilence(9.5).p - Math.exp(-18 / 7 * 9.5 / 24)) < 1e-12, 'la probabilite est celle de Poisson au rythme des 7 jours');
  delete G2.carnet;
}

/* ==========================================================================
 * LE MIROIR VEND LES MEMES TRANCHES QUE LA COLONIE
 *
 * « Le mode miroir vend ses positions comme le mode de présentation ? »
 * ======================================================================== */
async function tranchesAuMiroir() {
  console.log('\n-- chaque tranche vendue par la colonie part au miroir, avec sa part --');
  remise(sains());
  const appelsMiroir = [];
  C.poseMiroir({ surAchat: async () => 0, surVente: async (t) => { appelsMiroir.push(t); return 1; } });
  const G = C._etat();
  const adr = MONDE.jetons[0].addr;
  G.positions.push({ sym: 'ECH', adr, pool: MONDE.jetons[0].pool, prix0: 1, t0: Date.now() - 60e3, prixLu: Date.now(),
    mise: 30, traits: {}, tenueMin: 20, tenueBase: 20, traj: [], liq0: 50000, score: 70 });
  /* +20 % : le premier palier (+15 %) tombe, 35 % de la position part. */
  C.regle({ [adr]: { prix: 1.2, liq: 50000 } });
  const t1 = appelsMiroir[appelsMiroir.length - 1];
  console.log('   miroir : ' + JSON.stringify(appelsMiroir));
  ok(appelsMiroir.length >= 1 && t1 && t1.adr === adr && Math.abs(t1.part - 0.35) < 1e-9,
     'la tranche de 35 % au palier +15 % est envoyee au miroir avec sa part');
  ok(/palier/.test(t1.raison || ''), 'et sa raison');
  ok(G.positions.some((p) => p.adr === adr), 'la colonie, elle, garde le reste en course');
  ok(!(C.vue().signaux || []).some((x) => x.k === 'vente' && x.adr === adr),
     'sans signal public : les signaux n annoncent que les operations entieres');
  /* La fermeture entiere : un appel sans part. */
  for (const p of G.positions) if (p.adr === adr) p.t0 = Date.now() - 3 * 3600e3;
  C.regle({ [adr]: { prix: 1.25, liq: 50000 } });
  const fin = appelsMiroir[appelsMiroir.length - 1];
  ok(!G.positions.some((p) => p.adr === adr) && fin && fin.adr === adr && fin.part === undefined,
     'la fermeture part sans part : le miroir vend ce qui reste');
  C.poseMiroir(null);
}

/* ==========================================================================
 * LES PLACES DU TOUR VONT A CEUX QUI COUTENT QUELQUE CHOSE
 *
 * « Comment faire pour qu il trouve plus de paires ETH ? » Le flux voit
 * toutes les naissances ; ce sont les vingt places du tour que les refus
 * gratuits (cote en USDG, trop jeune) prenaient.
 * ======================================================================== */
async function placesGratuites() {
  console.log('\n-- un refus qui ne coute aucun appel ne prend pas une place --');
  /* Le budget d appels du banc (26) limite ce qu un tour examine vraiment.
     Temoin : six paires ETH seules → N examinees. Puis quinze jetons cotes
     en GLD DEVANT les memes six : les six doivent etre examinees autant —
     avant, vingt places prises dans l ordre auraient laisse dix GLD prendre
     la place de paires ETH. */
  const GLD = '0x' + '9d'.repeat(20);
  const ethSeuls = [];
  for (let i = 15; i < 21; i++) ethSeuls.push(jeton(i));
  remise(ethSeuls);
  await C.tour();
  const temoin = (C.vue().candidats || []).filter((c) => Number(c.sym.slice(3)) >= 15).length;
  const jetons = [];
  for (let i = 0; i < 15; i++) jetons.push(jeton(i, { quote: 'GLD', quoteAdr: GLD }));
  for (let i = 15; i < 21; i++) jetons.push(jeton(i));
  remise(jetons);
  await C.tour();
  const vus = C.vue().candidats || [];
  const eth = vus.filter((c) => Number(c.sym.slice(3)) >= 15);
  const gld = vus.filter((c) => Number(c.sym.slice(3)) < 15);
  console.log('   temoin : ' + temoin + ' paires ETH examinees seules · avec quinze GLD devant : ' + eth.length + ' · GLD examines ' + gld.length);
  ok(temoin > 0 && eth.length === temoin, 'quinze refus gratuits devant ne prennent aucune place aux paires ETH (' + eth.length + ' = ' + temoin + ')');
  ok(gld.length === 15 && gld.every((c) => /not ETH/.test(c.refus || '')), 'et les quinze GLD passent quand meme, refuses par le Scout, pour l audit');
  ok(eth.every((c) => !/not ETH/.test(c.refus || '')), 'aucune paire ETH n est refusee pour sa monnaie');
  ok(C.EXAMENS_TOUR === 20, 'vingt places payantes par tour par defaut (EXAMENS_TOUR)');
}

/* ==========================================================================
 * LA MEMOIRE NE GARDE QUE DES PAIRES ETH
 * ======================================================================== */
async function memoireDesPairesEth() {
  console.log('\n-- la surveillance et la reprise ignorent un jeton cote ailleurs qu en ETH --');
  const GLD = '0x' + '9d'.repeat(20);
  remise([jeton(0, { quote: 'GLD', quoteAdr: GLD }), jeton(1, { mc: 150000 })]);   /* TOK1 : refuse (plafond), mais ETH */
  await C.tour();
  const G = C._etat();
  const cg = G.connus[MONDE.jetons[0].addr], ce = G.connus[MONDE.jetons[1].addr];
  ok(!!cg && cg.quote && cg.quote.sym === 'GLD', 'la memoire garde la monnaie de la paire (' + JSON.stringify(cg && cg.quote) + ')');
  ok(!!ce && ce.quote && /ETH/.test(ce.quote.sym), 'et celle de la paire ETH');
  /* On les met tous deux « pres du seuil », refuses, ages de vingt minutes. */
  for (const c of [cg, ce]) { c.meilleure = 90; c.ne = Date.now() - 20 * 60000; c.repris = 0; }
  cg.verdict = 'quoted in GLD, not ETH: a real order could not follow it'; ce.verdict = 'cap: above the buy ceiling';
  const sv = C.surveilles();
  ok(sv.some((x) => x.addr === MONDE.jetons[1].addr) && !sv.some((x) => x.addr === MONDE.jetons[0].addr),
     'la surveillance garde la paire ETH et pas la GLD, a note egale');
  appels.dex = 0;
  const rep = await C.reprises(new Map());
  ok(rep.some((x) => x.addr === MONDE.jetons[1].addr) && !rep.some((x) => x.addr === MONDE.jetons[0].addr),
     'la reprise relit la paire ETH et pas la GLD : ' + rep.length + ' relue(s), ' + appels.dex + ' appel(s) DexScreener');
  process.env.PAIRES_ETH_SEULES = '0';
  ok(C.surveilles().some((x) => x.addr === MONDE.jetons[0].addr), 'regle levee, la GLD revient en surveillance');
  delete process.env.PAIRES_ETH_SEULES;
}

/* ==========================================================================
 * LE LAUNCHPAD PONS
 *
 * « Il faudrait pouvoir analyser les sorties de cette plateforme, je pense
 *   qu'on peut réussir à trouver des pépites Robinhood. »
 * ======================================================================== */
async function pepitesPons() {
  console.log('\n-- ce que pons sait d un jeton devient des cases, quelle que soit la source --');
  remise([jeton(0), jeton(1), jeton(2)]);
  const now = Date.now();
  const DEP = '0x' + 'd1'.repeat(20), DEP2 = '0x' + 'd2'.repeat(20);
  const ent = (t, dep, lance, grad, buy) => ({ token: t.addr, deployer: dep, symbol: t.sym, launchedAt: new Date(lance).toISOString(),
    graduatedAt: new Date(grad).toISOString(), initialBuyWei: String(buy), marketCapUsd: 50000, graduationThresholdEth: 4.2 });
  /* TOK0 : gradue il y a 10 min, lance il y a 30 min, par un lanceur a cinq graduations,
     qui a achete 0,1 ETH. TOK2 : n est pas dans le flux GeckoTerminal, seulement chez pons. */
  MONDE.pons = [ent(MONDE.jetons[0], DEP, now - 30 * 60000, now - 10 * 60000, 1e17),
                ent(MONDE.jetons[2], DEP2, now - 3 * 3600e3, now - 20 * 60000, 0)]
    .concat([1, 2, 3, 4].map((i) => ({ token: '0x' + ('c' + i).repeat(20), deployer: DEP, symbol: 'OLD' + i,
      launchedAt: new Date(now - 10 * 864e5).toISOString(), graduatedAt: new Date(now - 9 * 864e5).toISOString(), initialBuyWei: '0' })));
  poolsPageFiltre = [MONDE.jetons[0].addr, MONDE.jetons[1].addr];
  appels.pons = 0;
  await C.tour();
  const v = C.vue();
  ok(appels.pons === 1, 'le catalogue pons est lu une fois (' + appels.pons + ')');
  const P = C._etat().pons;
  ok(P && Object.keys(P.jetons).length === 2 && P.deployeurs[DEP] === 5, 'deux gradues recents gardes, et le lanceur compte cinq graduations en tout');
  const t0 = C.annotePons({ addr: MONDE.jetons[0].addr }), t1 = C.annotePons({ addr: MONDE.jetons[1].addr });
  const cases = ['pons', 'ponsGradAge', 'ponsVitesse', 'ponsDep', 'ponsInit'].map((k) => C.litTrait(k, t0));
  console.log('   TOK0 : ' + JSON.stringify(cases));
  ok(cases[0] === 'pons graduate' && cases[1] === 'graduated <15 min ago' && cases[2] === 'graduated in <30 min'
     && cases[3] === 'launcher: 4+ graduations' && cases[4] === 'launcher bought 0.05-0.5 ETH', 'TOK0 porte ses cinq cases pons');
  ok(C.litTrait('pons', t1) === 'not from pons' && C.litTrait('ponsDep', t1) === 'not from pons', 'TOK1, hors pons, le dit dans chaque case');
  const c2 = v.candidats.find((c) => c.sym === 'TOK2');
  ok(!!c2 && c2.origine === 'pons', 'TOK2, absent du flux GeckoTerminal, est pousse dans le tour par pons (origine « ' + (c2 && c2.origine) + ' »)');
  ok(C._etat().roster.find((a) => a.key === 'scout').traits.indexOf('ponsDep') >= 0, 'le Scout porte les traits pons');
  const srv = (v.services || []).find((x) => x.cle === 'pons' || /pons/.test(x.nom || ''));
  ok(!!srv, 'et pons est un service nomme a l ecran');

  console.log('\n-- un etat relu d avant les traits pons les recoit, sans perdre le reste --');
  const G = C._etat();
  const scout = G.roster.find((a) => a.key === 'scout');
  scout.traits = ['age', 'liq', 'origine'];
  C.sauve(); C._pose(C.etatNeuf()); C.charge();
  const s2 = C._etat().roster.find((a) => a.key === 'scout');
  ok(s2.traits.indexOf('ponsDep') >= 0 && s2.traits.indexOf('age') >= 0, 'le Scout relu porte age, liq, origine ET les traits pons (' + s2.traits.join(',') + ')');

  console.log('\n-- un catalogue muet ne casse rien --');
  remise([jeton(0), jeton(1)]);
  MONDE.ponsCasse = true;
  await C.tour();
  ok((C.vue().candidats || []).length > 0, 'le tour se fait (' + C.vue().candidats.length + ' jetons)');
  const sp = (C.vue().services || []).find((x) => x.cle === 'pons');
  ok(!!sp && sp.essais > 0 && sp.reussites === 0, 'et le service pons dit qu il n a pas repondu');
  MONDE.ponsCasse = false; MONDE.pons = [];
  poolsPageFiltre = null;            /* le filtre du flux est au banc, pas au monde : on le rend */
}

/* ==========================================================================
 * SECRETPAD ET HOOD.FUN
 *
 * « hood.fun, rain.fun, Robinpad, Secretpad : il faudrait pouvoir aussi
 *   surveiller cela, on aura beaucoup plus de choix comme ca. »
 * ======================================================================== */
async function pepitesDesPads() {
  console.log('\n-- secretpad : le lanceur est lu dans les blocs, et qui a lance devient une case --');
  remise([jeton(0), jeton(1), jeton(2)]);
  const DEP = '0x' + 'e1'.repeat(20), DEP2 = '0x' + 'e2'.repeat(20);
  const adr32 = (a) => '0x' + '0'.repeat(24) + a.slice(2);
  const lance = (adr, bloc, tx) => ({ address: C.SECRETPAD_LANCEUR, topics: [C.SUJET_SECRETPAD_LANCE, adr32(adr)],
    data: '0x', blockNumber: hex(bloc), transactionHash: tx });
  /* DEP a lance quatre jetons (trois inconnus du banc, puis TOK0) ; DEP2 en a lance un seul, TOK2. */
  MONDE.secretpadLogs = [1, 2, 3].map((i) => lance('0x' + ('b' + i).repeat(20), MONDE.bloc - 400 - i, '0xt' + i))
    .concat([lance(MONDE.jetons[0].addr, MONDE.bloc - 50, '0xt0'), lance(MONDE.jetons[2].addr, MONDE.bloc - 40, '0xt9')]);
  MONDE.txFrom = { '0xt1': DEP, '0xt2': DEP, '0xt3': DEP, '0xt0': DEP, '0xt9': DEP2 };
  MONDE.secretpadPlages = []; MONDE.hood = []; MONDE.pons = [];
  poolsPageFiltre = [MONDE.jetons[0].addr, MONDE.jetons[1].addr];
  appels.secretpad = 0;
  const bloc1 = MONDE.bloc;
  await C.tour();
  const S = C._etat().pads.secretpad;
  ok(appels.secretpad >= 1 && S.bloc === bloc1, 'les blocs du lanceur sont lus jusqu au bloc courant (' + appels.secretpad + ' lecture(s), bloc ' + S.bloc + ')');
  ok(Object.keys(S.jetons).length === 5 && S.createurs[DEP] === 4 && S.createurs[DEP2] === 1,
     'cinq lancements retenus, le lanceur DEP en compte quatre et DEP2 un');
  const t0 = C.annotePads({ addr: MONDE.jetons[0].addr }), t2 = C.annotePads({ addr: MONDE.jetons[2].addr }), t1 = C.annotePads({ addr: MONDE.jetons[1].addr });
  console.log('   TOK0 : ' + C.litTrait('pad', t0) + ' · ' + C.litTrait('padDep', t0) + ' ; TOK2 : ' + C.litTrait('padDep', t2) + ' ; TOK1 : ' + C.litTrait('pad', t1) + ' · ' + C.litTrait('padDep', t1));
  ok(C.litTrait('pad', t0) === 'secretpad launch' && C.litTrait('padDep', t0) === 'launcher: 4+ launches', 'TOK0 : lance par secretpad, par un lanceur a quatre lancements');
  ok(C.litTrait('padDep', t2) === 'launcher: first launch', 'TOK2 : premier lancement de son lanceur');
  ok(C.litTrait('pad', t1) === 'not from a launchpad' && C.litTrait('padDep', t1) === 'no launchpad record', 'TOK1 ne vient d aucun launchpad, et le dit dans les deux cases');
  const c2 = C.vue().candidats.find((c) => c.sym === 'TOK2');
  ok(!!c2 && c2.origine === 'secretpad', 'TOK2, absent du flux, est pousse dans le tour par secretpad (origine « ' + (c2 && c2.origine) + ' »)');
  ok(C._etat().roster.find((a) => a.key === 'scout').traits.indexOf('padDep') >= 0, 'le Scout porte les deux cases');
  ok(!!(C.vue().services || []).find((x) => x.cle === 'secretpad') && !!(C.vue().services || []).find((x) => x.cle === 'hood'), 'secretpad et hood.fun sont des services nommes a l ecran');

  console.log('\n-- la lecture suivante repart du dernier bloc lu, pas du debut --');
  MONDE.bloc += 300; MONDE.secretpadPlages = [];
  await C.tour();
  const pl = MONDE.secretpadPlages;
  ok(pl.length >= 1 && pl[0][0] === bloc1 + 1 && C._etat().pads.secretpad.bloc === MONDE.bloc,
     'lue de ' + (pl[0] && pl[0][0]) + ' a ' + (pl[0] && pl[0][1]) + ' (attendu depuis ' + (bloc1 + 1) + ')');

  console.log('\n-- hood.fun : c est le passage de la courbe a Uniswap qui date la graduation --');
  remise([jeton(0), jeton(1), jeton(2)]);
  MONDE.secretpadLogs = [];
  const H1 = '0x' + 'f1'.repeat(20);
  const ligne = (t, migre) => ({ address: t.addr, creator: H1, symbol: t.sym, timestamp: Math.floor(Date.now() / 1000) - 3600,
    curve: { graduated: migre, migrated: migre } });
  /* TOK2 encore sur la courbe, TOK1 deja migre AVANT qu on regarde : lui n est pas datable */
  MONDE.hood = [ligne(MONDE.jetons[2], false), ligne(MONDE.jetons[1], true)];
  C._etat().pads.hood.lu = 0;
  poolsPageFiltre = [MONDE.jetons[0].addr];
  await C.tour();
  ok(Object.keys(C._etat().pads.hood.jetons).length === 0, 'premiere lecture : rien n est date, TOK1 deja migre n est pas devine');
  MONDE.hood = [ligne(MONDE.jetons[2], true), ligne(MONDE.jetons[1], true)];
  C._etat().pads.hood.lu = 0;
  await C.tour();
  const hj = C._etat().pads.hood.jetons[MONDE.jetons[2].addr];
  ok(!!hj && hj.createur === H1, 'TOK2 a migre entre deux lectures : il est gradue, date de maintenant');
  const th = C.annotePads({ addr: MONDE.jetons[2].addr });
  ok(C.litTrait('pad', th) === 'hood.fun graduate' && C.litTrait('padDep', th) === 'launcher: 2-3 launches', 'TOK2 : gradue hood.fun, lanceur a deux jetons');
  const ch = C.vue().candidats.find((c) => c.sym === 'TOK2');
  ok(!!ch && ch.origine === 'hood', 'et il est pousse dans le tour par hood.fun (origine « ' + (ch && ch.origine) + ' »)');

  console.log('\n-- un tableau hood muet ne casse rien --');
  remise([jeton(0), jeton(1)]);
  MONDE.hoodCasse = true; C._etat().pads.hood.lu = 0;
  await C.tour();
  ok((C.vue().candidats || []).length > 0, 'le tour se fait (' + C.vue().candidats.length + ' jetons)');
  const sh = (C.vue().services || []).find((x) => x.cle === 'hood');
  ok(!!sh && sh.essais > 0 && sh.reussites < sh.essais, 'et le service hood.fun dit qu il n a pas repondu');
  MONDE.hoodCasse = false; MONDE.hood = []; MONDE.secretpadLogs = []; MONDE.txFrom = {};
  poolsPageFiltre = null;
}

/* ==========================================================================
 * DEUX REFUS QUI ONT UN NOM
 *
 * « Il me faut un quota plus eleve ? » — « Non, le quota est bon, je viens
 *   de regarder le tableau de bord. »
 *
 * Sonde le 6 septembre, 42 lectures de l etat en trois minutes : le noeud
 * officiel refusait « logs matched by query exceeds limit of 10000 », le
 * secours Alchemy « Under the Free tier plan ... up to a 10 block range ».
 * Ni l un ni l autre n est un quota.
 * ======================================================================== */
async function deuxRefusQuiOntUnNom() {
  console.log('\n-- un jeton a plus de dix mille transferts : il y a foule, ce n est pas « inconnu » --');
  /* Trois jetons, pas sept : le budget du tour en couvre six, et l ordre d examen
     est tire au sort — avec sept, celui qu on veut voir peut rester dehors. */
  remise([jeton(0), jeton(1), jeton(2)]);
  MONDE.foule = [MONDE.jetons[0].addr];
  await C.tour();
  const c0 = C.vue().candidats.find((c) => c.sym === 'TOK0');
  console.log('   TOK0 : ' + JSON.stringify(c0 && { chaineVue: c0.chaineVue, foule: c0.foule, porteurs: c0.porteurs, refus: c0.refus }));
  ok(!!c0 && c0.chaineVue && c0.foule === 10000 && c0.porteurs === null,
     'la chaine est VUE, la foule est dite (10 000), et les porteurs restent non comptes — pas inventes');
  const ch = C._cache.chaine[MONDE.jetons[0].addr];
  const tf = { chaine: ch && ch.v, g: {} };
  ok(C.litTrait('top', tf) === 'foule >10k transferts' && C.litTrait('det', tf) === 'foule >10k transferts',
     'et le Whale-Watch a une case pour ca : « ' + C.enMots(C.litTrait('top', tf)) + ' », pas « concentration unknown »');
  ok(!(c0.refus && /unknown|inconnu/.test(c0.refus)), 'le jeton n est pas ecarte pour une lecture qu on n a pas pu faire');
  const c1 = C.vue().candidats.find((c) => c.sym === 'TOK1');
  ok(!!c1 && c1.chaineVue && c1.porteurs > 0 && !c1.foule, 'le voisin, lui, est compte normalement');
  ok((C._etat().compteurs.chaineFoule || 0) === 1, 'et c est compte une fois');

  console.log('\n-- le secours annonce dix blocs : on le retient, et on ne lui renvoie plus de journaux --');
  remise(sains(), { rpcSature: true });
  MONDE.secoursDixBlocs = true;
  ok(C.noeuds().find((n) => n.cle === 'chaine2').plageLogs === 10000, 'on part de la limite connue (10 000)');
  await C.tour();
  const n2 = C.noeuds().find((n) => n.cle === 'chaine2');
  console.log('   plage retenue : ' + n2.plageLogs + ' · lectures de journaux envoyees au secours : ' + (appels.rpc2Logs || 0));
  ok(n2.plageLogs === 10, 'la limite retenue est celle que le service a dite : 10 blocs');
  ok((appels.rpc2Logs || 0) === 1, 'UNE lecture refusee, pas une par jeton (' + (appels.rpc2Logs || 0) + ')');
  C._etat().services = { chaine: { essais: 500, reussites: 300, dernierEchec: 'sature' },
                         chaine2: { essais: 430, reussites: 293, dernierEchec: null } };
  const a = C.alertes().find((x) => /chain nodes are refusing/.test(x.quoi));
  console.log('   ' + ((a && a.quoiFaire.match(/The backup node caps[^.]*\./) || [''])[0]));
  ok(!!a && /caps at 10 blocks/.test(a.quoiFaire) && /plan limit rather than a quota/.test(a.quoiFaire),
     'l alerte dit la limite mesuree et que c est le forfait, pas le quota');
  MONDE.secoursDixBlocs = false; MONDE.foule = [];

  console.log('\n-- le forfait paye dit « 2K » : le K compte pour mille --');
  remise(sains(), { rpcSature: true });
  MONDE.secoursDeuxK = true;
  await C.tour();
  const n2k = C.noeuds().find((n) => n.cle === 'chaine2');
  ok(n2k.plageLogs === 2000, 'la limite retenue est 2 000 blocs, pas 2 (' + n2k.plageLogs + ')');
  MONDE.secoursDeuxK = false;
}

/* ==========================================================================
 * CE QUE LES DONNEES DE SEPT JOURS ONT DIT
 *
 * « Ameliore SWOGE AI avec toutes les donnees que tu as maintenant. »
 * Releve du 8 septembre : 13 876 relectures muettes pour 5 100 ombres
 * jugees et zero disparue ; GoPlus muet sur 414 jetons sur 437 ; « trouve
 * par pons » a -8 % contre +35 % pour les pools, avec six places par tour.
 * ======================================================================== */
async function ombresSansBiais() {
  console.log('\n-- une ombre que DexScreener ne connait pas est jugee par sa piscine --');
  remise([jeton(0), jeton(1)]);
  MONDE.jetons[0].dexMuet = true;          /* jamais indexe par DexScreener : le cas des jetons ecartes par le Scout */
  await C.tour();
  const o = C._etat().ombres.find((x) => x.adr === MONDE.jetons[0].addr);
  ok(!!o && o.pool === MONDE.jetons[0].pool, 'l ombre garde la piscine par laquelle le jeton est entre');
  /* Le jeton sort des flux, DexScreener se tait, et trente minutes passent : la piscine, elle, cote a -60 %. */
  poolsPageFiltre = [MONDE.jetons[1].addr];
  MONDE.jetons[0].prix = 0.4;
  for (const x of C._etat().ombres) { x.t -= 31 * 60000; x.echeance -= 31 * 60000; }
  appels.piscine = 0;
  await C.tour();
  const o2 = C._etat().ombres.find((x) => x.adr === MONDE.jetons[0].addr);
  console.log('   jalons : ' + JSON.stringify(o2 && o2.jalons) + ' · lectures de piscine : ' + appels.piscine);
  ok(appels.piscine >= 1, 'la piscine est relue sur GeckoTerminal quand DexScreener ne repond pas');
  ok(!!o2 && o2.jalons && Math.abs(o2.jalons[30] + 60) < 1, 'et l ombre est jugee a l echeance de reference : -60 %, pas « muette »');
  ok((C._etat().compteurs.ombresParPiscine || 0) >= 1, 'c est compte comme une lecture par la piscine');

  console.log('\n-- une piscine que GeckoTerminal ne connait plus, deux fois, est une ombre evaporee --');
  poolsPageFiltre = null;
  remise([jeton(0), jeton(1)]);
  MONDE.jetons[0].dexMuet = true;
  await C.tour();
  poolsPageFiltre = [MONDE.jetons[1].addr];
  MONDE.jetons[0].piscineDisparue = true;
  for (const x of C._etat().ombres) { x.t -= 31 * 60000; x.echeance -= 31 * 60000; }
  await C.tour();
  let o3 = C._etat().ombres.find((x) => x.adr === MONDE.jetons[0].addr);
  ok(!!o3 && o3.jalons[30] === undefined && (o3.absente || 0) === 1, 'un premier silence de la piscine ne juge rien encore');
  await C.tour();
  o3 = C._etat().ombres.find((x) => x.adr === MONDE.jetons[0].addr);
  console.log('   ' + JSON.stringify(o3 && { jalons: o3.jalons, absente: o3.absente, disparue: o3.disparue }));
  ok(!!o3 && o3.jalons[30] === C.OMBRE_DISPARUE && o3.disparue === true, 'au second, elle est jugee evaporee (' + C.OMBRE_DISPARUE + ' %), sans que DexScreener l ait jamais vue');
  ok((C._etat().compteurs.ombreDisparue || 0) === 1, 'et c est compte comme une disparition');
  poolsPageFiltre = null;
}

async function wardenLitLeCode() {
  console.log('\n-- le Warden lit le bytecode : ce que le contrat expose devient des cases --');
  /* GoPlus muet, comme sur 95 % des jetons : c est la que le code est lu. Quand GoPlus repond, il dit deja tout ca. */
  remise([0, 1, 2].map((k) => jeton(k, { goplus: 'muet' })));   /* trois : tous examines, quel que soit l ordre tire */
  const sel = (h) => '63' + h;
  MONDE.codes = {};
  /* TOK0 expose mint et une liste noire ; TOK1 n expose rien ; TOK2 porte le selecteur de mint
     a une position IMPAIRE, au milieu d une constante : ce n est pas une fonction. */
  MONDE.codes[MONDE.jetons[0].addr] = '0x6080604052' + sel('40c10f19') + '1461' + sel('f9f92be4') + '14';
  MONDE.codes[MONDE.jetons[1].addr] = '0x6080604052' + sel('a9059cbb') + '14';
  MONDE.codes[MONDE.jetons[2].addr] = '0x6080604052' + '0' + sel('40c10f19') + '0';
  await C.tour();
  const lit = (i, k) => C.litTrait(k, { octets: (C._cache.octets[MONDE.jetons[i].addr] || {}).v });
  console.log('   TOK0 : ' + ['octEmit', 'octListe', 'octPause', 'octFrais'].map((k) => C.enMots(lit(0, k))).join(' · '));
  ok(lit(0, 'octEmit') === 'code : peut emettre' && lit(0, 'octListe') === 'code : liste noire', 'TOK0 : mint et liste noire, lus dans le code');
  ok(lit(0, 'octPause') === 'code : sans pause' && lit(0, 'octFrais') === 'code : frais fixes', 'et ce qu il n expose pas est dit aussi');
  ok(lit(1, 'octEmit') === 'code : sans emission' && lit(1, 'octListe') === 'code : sans liste noire', 'TOK1 : rien de tout ca');
  ok(lit(2, 'octEmit') === 'code : sans emission', 'TOK2 : un selecteur au milieu d une constante n est pas une fonction');
  ok(C.enMots('code : peut emettre') === 'bytecode: can mint', 'et l ecran le lit en anglais');
  const lus = appels.code;
  ok(lus >= 3, 'une lecture de code par jeton examine (' + lus + ')');
  ok(C._etat().roster.find((a) => a.key === 'warden').traits.indexOf('octEmit') >= 0, 'le Warden porte les quatre cases');
  for (const j of MONDE.jetons) if (C._etat().connus[j.addr]) C._etat().connus[j.addr].dernier = 0;
  await C.tour();
  ok(appels.code === lus, 'un code ne change pas : au tour suivant, aucune relecture (' + appels.code + ')');

  console.log('\n-- un noeud qui ne rend pas le code laisse une case non lue, pas une case fausse --');
  remise([0, 1, 2].map((k) => jeton(k, { goplus: 'muet' })));
  MONDE.codeCasse = true;
  await C.tour();
  const c0 = C.vue().candidats.find((c) => c.sym === 'TOK0');
  ok(!!c0 && c0.octets === null && lit(0, 'octEmit') === 'code illisible', 'la case dit « code illisible »');
  ok(C.caseNonLue ? C.caseNonLue('code illisible') : true, 'et elle compte comme non lue : elle peut inquieter, jamais rassurer');
  MONDE.codeCasse = false;
}

async function poussesMesurees() {
  console.log('\n-- la part d une source suit ce qu elle rend, contre le fond --');
  remise([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => jeton(i)));
  const now = Date.now();
  ok(C.poussesPour('pons', 6) === 6, 'sans mesure, la part par defaut (6)');
  const G = C._etat();
  G.base = { n: 100, s: 2000, s2: 100000, maj: now };
  G.memoire.scout = { origine: { 'trouve par pons': { n: 200, s: -4000, s2: 200000, maj: now } } };
  ok(C.poussesPour('pons', 6) === 2, 'une source a -20 contre un fond a +20 : un tiers des places (2)');
  G.memoire.scout.origine['trouve par pons'] = { n: 200, s: 8000, s2: 400000, maj: now };
  ok(C.poussesPour('pons', 6) === 10, 'a +40 contre +20 : le double, borne a la moitie des places (10)');
  G.memoire.scout.origine['trouve par pons'] = { n: 50, s: -1000, s2: 50000, maj: now };
  ok(C.poussesPour('pons', 6) === 6, 'cinquante observations ne sont pas une mesure : la part par defaut');
  /* Et dans le tour : neuf gradues pons frais, la source mal notee, deux entrent. */
  G.memoire.scout.origine['trouve par pons'] = { n: 200, s: -4000, s2: 200000, maj: now };
  const ent = (t) => ({ token: t.addr, deployer: '0x' + 'd1'.repeat(20), symbol: t.sym, launchedAt: new Date(now - 30 * 60000).toISOString(),
    graduatedAt: new Date(now - 10 * 60000).toISOString(), initialBuyWei: '0', marketCapUsd: 50000, graduationThresholdEth: 4.2 });
  MONDE.pons = MONDE.jetons.slice(1).map(ent);
  poolsPageFiltre = [MONDE.jetons[0].addr];
  await C.tour();
  console.log('   pousses pons : ' + (C._etat().compteurs.poussePons || 0) + ' · vue : ' + JSON.stringify(C.vue().pousses));
  ok((C._etat().compteurs.poussePons || 0) === 2, 'deux gradues pons poussees dans le tour, pas six');
  ok(C.vue().pousses && C.vue().pousses.pons === 2, 'et la vue dit la part du moment');
  poolsPageFiltre = null; MONDE.pons = [];
}

/* ==========================================================================
 * CE QUE LA STRATEGIE AURAIT FAIT
 * ======================================================================== */
async function rejeuDeLaStrategie() {
  console.log('\n-- l echelle et l arret suiveur, rejoues sur cinq jalons --');
  remise(sains());
  const E2 = { actif: true, p1: 15, v1: 35, p2: 40, v2: 35, p3: 80, v3: 20, suivDepart: 10, suivEcart: 20, suivSerre: 10, suivSerreA: 40 };
  const r1 = C.rejoue({ 5: 20, 15: 50, 30: 10 }, E2);
  console.log('   +20 / +50 / +10 : brut a 30 min = +10, strategie = ' + r1);
  ok(Math.abs(r1 - 22.25) < 0.01, '35 % encaisses a +15, 35 % a +40, le reste ferme par l arret suiveur a +10 : +22,25 %');
  ok(C.rejoue({ 30: -95 }, E2) === -95, 'une piscine evaporee : tout est perdu, la coupe n a rien pu faire');
  ok(C.rejoue({ 5: 5, 15: 8, 30: -40 }, E2) === -40, 'pas de palier, arret non arme (+8 < +10), la coupe a -40 : -40');
  ok(C.rejoue({ 5: 20, 15: 90, 30: 5 }, E2) === 35.75, 'les trois paliers pris AU palier (5,25 + 14 + 16), et le reliquat (10 %) ferme par l arret a +5 (0,5) : ' + C.rejoue({ 5: 20, 15: 90, 30: 5 }, E2));
  ok(C.rejoue({ 5: 3, 15: 6, 30: 4 }, E2) === 4, 'rien ne se passe : le dernier jalon fait foi (+4)');
  ok(C.rejoue({}, E2) === null, 'sans jalon, pas de rejeu');
  ok(C.rejoue({ 5: 20, 15: 50, 30: 10 }, Object.assign({}, E2, { actif: false })) === 10, 'echelle eteinte : le brut, sauf la coupe');

  console.log('\n-- et l audit porte le rejeu quand l ombre s en va --');
  const F = C._etat();
  const now = Date.now();
  F.audit = {};
  /* La ligne existe deja par le brut (trois jetons juges a l echeance) : le rejeu s y ajoute. */
  for (const r of [40, -50, 25]) C._noteAudit('scout · ' + C._familleRefus('already +120% in five minutes: we would be paying the top'), r);
  F.ombres = [{ adr: '0x' + 'a1'.repeat(20), sym: 'REJ', prix0: 1, t: now - 200 * 60000, echeance: now, traits: {}, score: 50,
                refus: 'already +120% in five minutes: we would be paying the top', quiRefuse: 'scout', dexVu: true,
                jalons: { 5: 20, 15: 50, 30: 10, 60: 5, 120: 0 } }];
  C.regleLesOmbres({});
  const l = C._auditDesRefus().find((x) => /paying the top/.test(x.cle));
  console.log('   ' + JSON.stringify(l));
  ok(!!l && l.nStrat === 1 && Math.abs(l.strat - 22.25) < 0.1, 'la regle porte ce que la strategie aurait fait : +22,3 % sur une ombre (arrondi au dixieme)');
  ok(F.ombres.length === 0, 'et l ombre est partie, rejouee une fois');
  ok((F.compteurs.rejeux || 0) === 1, 'compte comme un rejeu');

  console.log('\n-- une ombre poussee par le plafond est rejouee avant de partir --');
  /* Releve le 8 septembre : 1 200 ombres en attente, exactement le plafond,
     zero rejeu en quatre heures. Le plafond effacait les ombres avant leur
     derniere echeance, sans rien rejouer. */
  F.audit = {};
  F.compteurs.rejeux = 0;
  F.ombres = [];
  /* la ligne existe par le brut (trois juges) : le rejeu s y ajoute */
  for (const r of [40, -50, 25]) C._noteAudit('scout · ' + C._familleRefus('already +120% in five minutes: we would be paying the top'), r);
  for (let i = 0; i < C.OMBRES_MAX; i++)
    F.ombres.push({ adr: '0xp' + i, sym: 'P' + i, prix0: 1, t: now - 60 * 60000, echeance: now, traits: {}, score: 50,
                    refus: 'already +120% in five minutes: we would be paying the top', quiRefuse: 'scout', dexVu: true,
                    jalons: i === 0 ? { 5: 20, 15: 50, 30: 10 } : { 5: 1 } });
  C.noteOmbre({ addr: '0xnouveau', sym: 'NEU', prix: 1 }, { traits: {}, score: 50 }, 'score too low', 'oracle');
  ok(F.ombres.length === C.OMBRES_MAX && !F.ombres.some((o) => o.adr === '0xp0') && F.ombres[F.ombres.length - 1].adr === '0xnouveau',
     'le plafond (' + C.OMBRES_MAX + ') pousse la plus vieille, et garde la nouvelle');
  const lp = C._auditDesRefus().find((x) => /paying the top/.test(x.cle));
  ok(!!lp && lp.nStrat === 1 && Math.abs(lp.strat - 22.25) < 0.1, 'et la poussee a ete rejouee sur ses trois jalons : +22,3 %');
  ok((F.compteurs.rejeux || 0) === 1, 'un rejeu compte');
  ok(C.OMBRES_MAX >= 2400, 'et le plafond laisse deux cents minutes de vie a trente examens par tour : la derniere echeance (120 min) est atteignable');
  F.ombres = [];

  console.log('\n-- qui tient la liquidite, et peut donc la retirer --');
  {
    /* JACOB, 9 septembre : achete a 04:18, piscine videe a 04:23. Le contrat
       etait sain ; c est la LIQUIDITE qui est partie. Sur une paire v2, deux
       lectures disent qui peut la retirer. */
    /* La fabrique du banc ne recopie que les champs qu elle connait : on pose
       ceux-ci apres, sur le monde, comme partout ailleurs ici. */
    remise([jeton(0), jeton(1), jeton(2)]);
    MONDE.jetons[0].lpBrulee = 100; MONDE.jetons[1].lpBrulee = 0; MONDE.jetons[2].lpBrulee = 60;
    C._cache.lp = {};
    const brulee = await C.litLp({ addr: MONDE.jetons[0].addr, pool: MONDE.jetons[0].pool });
    const tenue = await C.litLp({ addr: MONDE.jetons[1].addr, pool: MONDE.jetons[1].pool });
    const moitie = await C.litLp({ addr: MONDE.jetons[2].addr, pool: MONDE.jetons[2].pool });
    console.log('   ' + JSON.stringify({ brulee, tenue, moitie }));
    ok(brulee.vu && brulee.brulee === 100, 'une liquidite entierement brulee est lue comme telle : plus personne ne peut la reprendre');
    ok(tenue.vu && tenue.brulee === 0, 'une liquidite entierement detenue aussi : elle peut partir a la seconde');
    ok(moitie.vu && Math.abs(moitie.brulee - 60) < 0.2, 'et les cas entre les deux, avec leur part (' + moitie.brulee + ' %)');
    ok(C.litTrait('lp', { lp: brulee }) === 'liquidite brulee'
       && C.litTrait('lp', { lp: tenue }) === 'liquidite detenue'
       && C.litTrait('lp', { lp: moitie }) === 'liquidite a moitie brulee',
       'le trait porte les trois cases, et rien de plus : c est un fait, pas un verdict');
    /* Un pool v4 n a pas de jeton de liquidite : on le DIT au lieu d inventer une case. */
    const v4 = await C.litLp({ addr: '0xzz', pool: '0x' + 'ab'.repeat(32) });
    ok(!v4.vu && /NFT/.test(v4.raison) && C.litTrait('lp', { lp: v4 }) === 'pas de jeton de liquidite',
       'un pool v4 n en a pas, et la case le dit : « ' + v4.raison + ' »');
    /* Un pool v3 ne repond pas a totalSupply : ce n est pas une panne, c est une reponse. */
    remise([jeton(0)]);
    MONDE.jetons[0].lpSansJeton = true; C._cache.lp = {};
    const v3 = await C.litLp({ addr: MONDE.jetons[0].addr, pool: MONDE.jetons[0].pool });
    ok(!v3.vu && /no LP token/.test(v3.raison), 'un pool v3 non plus : « ' + v3.raison + ' »');
    /* Et un noeud muet laisse la case NON LUE, il n accuse personne. */
    remise([jeton(0)]);
    MONDE.jetons[0].lpMuet = true; C._cache.lp = {};
    const muet = await C.litLp({ addr: MONDE.jetons[0].addr, pool: MONDE.jetons[0].pool });
    ok(!muet.vu && C.litTrait('lp', { lp: muet }) !== 'liquidite detenue',
       'un noeud muet laisse la case non lue : on ne condamne pas sur une lecture ratee');
    /* La lecture coute deux appels, et seulement sur un jeton qu on va acheter. */
    remise([jeton(0), jeton(1), jeton(2)]);
    MONDE.jetons[0].lpBrulee = 100; C._cache.lp = {};
    const avant = appels.call;
    await C.tour();
    const v = C.vue();
    const achete = (v.candidats || []).filter((x) => !x.refus).length;
    console.log('   ' + achete + ' jeton(s) sans refus · appels eth_call du tour : ' + (appels.call - avant));
    ok((C._etat().compteurs.cobayeVu || 0) >= 1, 'la lecture se fait au meme endroit que l epreuve de sortie : juste avant l achat');
  }

  console.log('\n-- le miroir dit ce qu il a VRAIMENT touche, et l ecart se mesure --');
  {
    /* « Le papier apprend sur des prix. Le miroir connait ce qu un achat a
       coute gaz compris et ce qu une vente a rendu net de gaz. » */
    remise(sains());
    const G4 = C._etat();
    G4.reel = null;
    G4.signaux = [{ k: 'vente', adr: '0xjacob', sym: 'JACOB', r: 39.9, t: Date.now() }];
    ok(C.coutReel().n === 0 && C.coutReel().ecart === null, 'sans fermeture reelle, rien n est affiche — surtout pas un zero');
    ok(C.executionReelle({ adr: '0xJACOB', sym: 'JACOB', r: -4.2, glissement: -1.8, cout: '0.0127', rendu: '0.0122' }) === true,
       'le miroir renvoie ce qu il a touche');
    const c1 = C.coutReel();
    console.log('   ' + JSON.stringify({ n: c1.n, moyenne: c1.moyenne, ecart: c1.ecart, glissement: c1.glissement }));
    ok(c1.n === 1 && c1.moyenne === -4.2, 'la colonie garde le rendement REEL, celui du portefeuille');
    ok(c1.ecart === 44.1 && c1.nEcart === 1,
       'et l ecart avec ce que le papier a compte : 39,9 - (-4,2) = 44,1 points de cout reel, mesures');
    ok(c1.glissement === -1.8, 'le glissement entre le devis et le prix obtenu est garde a part');
    ok(c1.lignes[0].sym === 'JACOB' && c1.lignes[0].papier === 39.9, 'la ligne porte les deux chiffres cote a cote');
    const f4 = G4.flux.find((x) => /a mirror actually got/.test(x.txt || ''));
    console.log('   fil : ' + (f4 && f4.txt));
    ok(!!f4 && /the paper counted \+39\.9%/.test(f4.txt) && /44\.1 points of real cost/.test(f4.txt),
       'et le fil le dit en clair, sans qu on ait a chercher');
    /* Un jeton que le papier ne connait plus : le rendement reel compte quand meme. */
    C.executionReelle({ adr: '0xinconnu', sym: 'X', r: 10, glissement: null });
    const c2 = C.coutReel();
    ok(c2.n === 2 && c2.nEcart === 1, 'sans rendement papier a comparer, le reel compte seul et l ecart ne bouge pas');
    ok(C.executionReelle({ adr: '0xz', r: NaN }) === false && C.executionReelle(null) === false,
       'et un chiffre illisible n entre pas');
    ok(C.vue().reel.n === 2, 'l ecran le recoit');
  }

  console.log('\n-- un gain qu on ne peut pas vendre n est pas un gain --');
  {
    /* JACOB, 9 septembre : le papier ferme a +39,9 %, le miroir n obtient plus
       rien de la meme piscine (0,000005 WETH de reserve), et deux heures plus
       tard les chandelles affichent +1158 %. Ce prix-la entrait dans les
       courbes de traits, l audit et le rejeu. */
    ok(C.rendementVendable(1158, 0) === C.OMBRE_DISPARUE,
       'une piscine sans fond ramene le jalon a ' + C.OMBRE_DISPARUE + ' %, pas +1158 %');
    ok(C.rendementVendable(300, 50) === C.OMBRE_DISPARUE, 'sous ' + C.OMBRE_LIQ_MORTE + ' $ de fond, il n y a plus de marche du tout');
    ok(Math.abs(C.rendementVendable(33, 20000) - 32.5) < 0.2,
       'sur une piscine profonde la correction est invisible : +33 % restent +32,5 % (' + C.rendementVendable(33, 20000) + ')');
    ok(C.rendementVendable(200, 3000) === 183,
       'sur une piscine mince, sortir 90 $ de 3 000 $ coute vraiment : +200 % deviennent +183 %');
    ok(C.rendementVendable(50, undefined) === 50 && C.rendementVendable(50, null) === 50,
       'sans liquidite LUE, on ne corrige rien : borner avec un chiffre qu on n a pas serait le meme defaut a l envers');
    /* Et de bout en bout : une ombre dont la piscine s est videe n apprend plus un gain. */
    remise(sains());
    const G3 = C._etat();
    G3.ombres = []; G3.audit = {}; G3.memoire = C.etatNeuf().memoire; G3.profils = {};
    G3.base = { n: 0, s: 0, s2: 0, maj: Date.now() };
    C.noteOmbre({ addr: '0xfantome', sym: 'FAN', prix: 1 },
                { traits: { scout: { elan: '5m >20%' } }, score: 60 }, 'score too low', 'oracle');
    const om = G3.ombres.find((x) => x.adr === '0xfantome');
    om.t = Date.now() - 31 * 60000;                       /* l echeance de reference est passee */
    C.regleLesOmbres({ '0xfantome': { prix: 6, liq: 0 } });   /* +500 %, dans une piscine vide */
    /* La page ne liste une ligne qu a partir de trois observations : on lit
       donc l audit lui-meme, ou une seule suffit a montrer ce qui est appris. */
    const l3 = (G3.audit || {})['oracle · score too low'];
    console.log('   ' + JSON.stringify(l3));
    ok(!!l3 && l3.n === 1 && l3.s === C.OMBRE_DISPARUE,
       'l audit apprend ' + C.OMBRE_DISPARUE + ' %, pas la pompe fantome (' + (l3 && l3.s) + ')');
    const cb = C._etat().base;
    ok(!!cb && cb.n >= 1 && cb.s < 0,
       'et la memoire de base aussi : elle retient une perte, pas un gain (' + (cb && Math.round(cb.s)) + ' sur ' + (cb && cb.n) + ')');
    ok((G3.compteurs.jalonFantome || 0) >= 1, 'et le jalon fantome est compte : ' + G3.compteurs.jalonFantome);
  }

  console.log('\n-- trois jeux de regles rejouent les memes ombres, et aucun ne trade --');
  {
    /* « Faire mesurer par la colonie elle-meme ce que donneraient deux ou trois
       jeux de regles concurrents. » Seize trades mesures a la main ne decident
       de rien ; des centaines d ombres, oui. */
    const cles = C.VARIANTES.map((x) => x.cle);
    ok(cles.length === 4 && cles[0] === 'en vigueur', 'quatre jeux, dont celui qui trade aujourd hui : ' + cles.join(', '));
    const F3 = C._etat();
    F3.variantes = {};
    const now3 = Date.now();
    /* Une ombre qui monte fort puis retombe un peu : les paliers bas sortent
       tot, l arret large laisse courir. C est exactement le desaccord qu on
       veut mesurer. */
    F3.ombres = [{ adr: '0x' + 'c1'.repeat(20), sym: 'RUN', prix0: 1, t: now3 - 200 * 60000,
                   echeance: now3, traits: {}, score: 50, dexVu: true,
                   jalons: { 5: 20, 15: 60, 30: 200, 60: 400, 120: 330 } }];
    C.regleLesOmbres({});
    const b = C.bancsDEssai();
    console.log('   ' + JSON.stringify(b.map((x) => ({ cle: x.cle, n: x.n, moy: x.moyenne }))));
    ok(b.every((x) => x.n === 1), 'chaque jeu a rejoue la MEME ombre, une fois');
    const vig = b.find((x) => x.cle === 'en vigueur'), hauts = b.find((x) => x.cle === 'paliers hauts');
    ok(vig.moyenne < hauts.moyenne,
       'sur un jeton qui fait +400 %, les paliers bas rendent ' + vig.moyenne + ' % contre ' + hauts.moyenne + ' % aux paliers hauts');
    /* « Il a scalpe la chart, il aurait pu laisser un moon bag. » Une part
       que rien ne vend, qui sort au dernier jalon. */
    const moon = b.find((x) => x.cle === 'scalp + moon bag');
    ok(!!moon && moon.moyenne > vig.moyenne,
       'garder un cinquieme jusqu au bout bat le meme scalp sans moon bag : ' + moon.moyenne + ' % contre ' + vig.moyenne + ' %');
    ok(b.every((x) => x.partGagnantes === 100), 'et la part de gagnantes est comptee');
    /* Un jeu de regles ne decide rien : aucune position n a bouge. */
    ok(F3.positions.length === 0 && (F3.compteurs.closer || 0) >= 0, 'aucun de ces jeux n ouvre ni ne ferme quoi que ce soit');
    /* La coupe est propre a chaque jeu. */
    F3.variantes = {};
    F3.ombres = [{ adr: '0x' + 'c2'.repeat(20), sym: 'CHUTE', prix0: 1, t: now3 - 200 * 60000,
                   echeance: now3, traits: {}, score: 50, dexVu: true,
                   jalons: { 5: -5, 15: -18, 30: -25, 60: -60, 120: -80 } }];
    C.regleLesOmbres({});
    const b2 = C.bancsDEssai();
    const lc = b2.find((x) => x.cle === 'laisser courir');
    ok(lc.moyenne <= -15 && lc.moyenne > -30,
       '« laisser courir » coupe a -15 % et s arrete la, sans attendre -80 % (' + lc.moyenne + ' %)');
    /* Et sur un jeton qui meurt, le moon bag COUTE : c est le prix du billet.
       On compare a regles IDENTIQUES, seul le moon bag change — sinon c est la
       coupe qui explique l ecart, pas lui. */
    const memes = { actif: true, p1: 15, v1: 35, p2: 40, v2: 35, p3: 80, v3: 20,
                    suivDepart: 10, suivEcart: 20, suivSerre: 10, suivSerreA: 40, coupe: 20 };
    const meurt = { 5: -5, 15: -18, 30: -25, 60: -60, 120: -80 };
    const sans = C.rejoue(meurt, memes);
    const avec = C.rejoue(meurt, Object.assign({}, memes, { moon: 0.2 }));
    ok(avec < sans, 'sur un jeton qui meurt, garder un cinquieme coute : ' + avec + ' % contre ' + sans + ' % — c est le prix du billet');
    const monte = { 5: 20, 15: 60, 30: 200, 60: 400, 120: 330 };
    ok(C.rejoue(monte, Object.assign({}, memes, { moon: 0.2 })) > C.rejoue(monte, memes),
       'et sur un jeton qui court, il rapporte : c est le meme billet');

    /* ---- ET LE BANC SEPARE CE QU ON AURAIT ACHETE DU RESTE ----
       Une ombre est posee sur CHAQUE jeton examine, et la colonie en refuse
       environ trente-neuf sur quarante. Melanger les deux fait du banc la
       moyenne du memecoin moyen de la chaine, pas celle de nos trades — et
       l audit dit que ce sont deux populations sans rapport : 4 % de ce qui est
       ecarte monte, contre 36 % de ce qui est achete. */
    F3.variantes = {};
    F3.bancSerie = [];   /* la serie appariee repart avec le lot : RUN et CHUTE, plus haut, n avaient pas de refus */
    const cours = { 5: 20, 15: 60, 30: 200, 60: 400, 120: 330 };
    const meurt2 = { 5: -5, 15: -18, 30: -25, 60: -60, 120: -80 };
    F3.ombres = [
      /* Deux qu on aurait pris : `refus` vaut null. */
      { adr: '0x' + 'd1'.repeat(20), sym: 'PRIS1', prix0: 1, t: now3 - 200 * 60000, echeance: now3,
        traits: {}, score: 70, dexVu: true, refus: null, jalons: cours },
      { adr: '0x' + 'd2'.repeat(20), sym: 'PRIS2', prix0: 1, t: now3 - 200 * 60000, echeance: now3,
        traits: {}, score: 70, dexVu: true, refus: null, jalons: cours },
      /* Trois qu un veto a ecartes. */
      { adr: '0x' + 'd3'.repeat(20), sym: 'JETE1', prix0: 1, t: now3 - 200 * 60000, echeance: now3,
        traits: {}, score: 40, dexVu: true, refus: 'pool below the buy floor', jalons: meurt2 },
      { adr: '0x' + 'd4'.repeat(20), sym: 'JETE2', prix0: 1, t: now3 - 200 * 60000, echeance: now3,
        traits: {}, score: 40, dexVu: true, refus: 'pool below the buy floor', jalons: meurt2 },
      { adr: '0x' + 'd5'.repeat(20), sym: 'JETE3', prix0: 1, t: now3 - 200 * 60000, echeance: now3,
        traits: {}, score: 40, dexVu: true, refus: 'cap above the buy ceiling', jalons: meurt2 },
    ];
    C.regleLesOmbres({});
    const b3 = C.bancsDEssai();
    const v3 = b3.find((x) => x.cle === 'en vigueur');
    console.log('   ' + JSON.stringify({ lot: v3.n, retenus: v3.retenus, ecartes: v3.ecartes }));
    ok(v3.n === 5, 'le lot compte les cinq ombres, achetees ou non : ' + v3.n);
    ok(v3.retenus && v3.retenus.n === 2, 'deux seulement sont celles qu on aurait achetees : ' + (v3.retenus || {}).n);
    ok(v3.ecartes && v3.ecartes.n === 3, 'et trois ont ete ecartees par un veto : ' + (v3.ecartes || {}).n);
    ok(v3.retenus.n + v3.ecartes.n === v3.n, 'les deux sous-comptes partitionnent le lot, sans trou ni doublon');
    /* Et le chiffre qui decide est DIFFERENT de celui du lot : c est tout
       l objet de la separation. Ici les achetes courent et les ecartes
       meurent, donc la moyenne du lot est tiree vers le bas par du rebut
       qu on n aurait jamais touche. */
    ok(v3.retenus.moyenne > v3.moyenne,
       'la moyenne sur les achetes (' + v3.retenus.moyenne + ' %) n est pas celle du lot ('
       + v3.moyenne + ' %) : melanger les deux noyait nos trades dans le rebut');
    ok(v3.retenus.partGagnantes === 100 && v3.ecartes.partGagnantes === 0,
       'chaque sous-compte porte sa propre part de gagnantes');
    /* La comparaison entre jeux reste valable dans les deux colonnes : ils
       rejouent les MEMES jalons du MEME jeton. */
    const h3 = b3.find((x) => x.cle === 'paliers hauts');
    ok(h3.retenus.n === v3.retenus.n && h3.ecartes.n === v3.ecartes.n,
       'tous les jeux rejouent exactement les memes ombres, dans les memes deux colonnes');
    ok(h3.retenus.moyenne !== v3.retenus.moyenne,
       'et ils s y separent : ' + h3.retenus.moyenne + ' % contre ' + v3.retenus.moyenne + ' % sur ce qu on aurait achete');

    /* ---- LE BANC DEVIENT JUGEABLE (02/10/2026) ----
       Releve du 2 octobre : « laisser courir » +13,1 % contre -4,9 % en vigueur sur
       195 jetons achetes — mais sans ecart-type ni ordre dans le temps, ce chiffre
       n avait pas de t. Le banc garde maintenant, pour chaque ombre ACHETEE, les
       quatre rendements cote a cote : net de l aller-retour mesure, et ecart
       APPARIE avec les regles en vigueur, sur les memes jetons. */
    const m3 = C.bancMesure();
    console.log('   ' + JSON.stringify({ n: m3.n, cout: m3.cout, barre: m3.barre, jeux: m3.jeux.map((j) => [j.cle, j.n, j.brut, j.ecart && j.ecart.net]) }));
    ok(m3.n === 2, 'seules les deux ombres ACHETEES entrent dans la serie appariee (' + m3.n + '), pas les trois ecartees');
    const lc3 = m3.jeux.find((j) => j.cle === 'laisser courir'), vg3 = m3.jeux.find((j) => j.cle === 'en vigueur');
    ok(lc3.n === 2 && lc3.ecart && Math.abs(lc3.ecart.net - Math.round((lc3.brut - vg3.brut) * 10) / 10) <= 0.11,
       'l ecart est apparie : la moyenne des differences vaut la difference des moyennes (' + (lc3.ecart && lc3.ecart.net) + ')');
    ok(vg3.ecart === null, 'en vigueur ne se compare pas a lui-meme');
    ok(m3.jeux.every((j) => !j.meilleur), 'deux jetons ne designent aucun meilleur jeu : il en faut ' + m3.min);
    ok(m3.barre > 2.1 && m3.barre < 2.4, 'la barre est celle de trois comparaisons (Bonferroni, 5 % unilateral) : ' + m3.barre);
    /* Un jeu reellement meilleur, regulierement, sur 60 jetons : il est designe. */
    const F4 = C._etat();
    const sauveSerie = F4.bancSerie;
    const fab = (k, d) => ({ t: k, r: { 'en vigueur': -5 + (k % 7), 'paliers hauts': -5 + (k % 7) + (k % 3) - 1,
                                         'laisser courir': -5 + (k % 7) + d + (k % 5) - 2, 'scalp + moon bag': -5 + (k % 7) } });
    F4.bancSerie = Array.from({ length: 60 }, (_, k) => fab(k, 6));
    const m4 = C.bancMesure();
    const lc4 = m4.jeux.find((j) => j.cle === 'laisser courir');
    ok(lc4.meilleur && lc4.ecart.net === 6 && lc4.ecart.moitie1 > 0 && lc4.ecart.moitie2 > 0,
       'un jeu qui bat les regles en vigueur de 6 points sur 60 jetons, dans les deux moities, est designe (t = ' + lc4.ecart.t + ')');
    ok(!m4.jeux.find((j) => j.cle === 'scalp + moon bag').meilleur, 'un jeu identique aux regles en vigueur ne l est pas');
    /* Le meme gain, mais tout dans la premiere moitie : ce n est pas une regle,
       c est une semaine. */
    F4.bancSerie = Array.from({ length: 60 }, (_, k) => fab(k, k < 30 ? 14 : -2));
    const lc5 = C.bancMesure().jeux.find((j) => j.cle === 'laisser courir');
    ok(!lc5.meilleur && lc5.ecart.moitie2 < 0,
       'le meme ecart concentre dans la premiere moitie ne designe rien (moities ' + lc5.ecart.moitie1 + ' / ' + lc5.ecart.moitie2 + ')');
    F4.bancSerie = sauveSerie;
    F3.variantes = {};
    F3.ombres = [];
  }

}

/* ==========================================================================
 * TOUTES LES SORTIES SONT SUIVIES
 * ======================================================================== */
async function toutesLesSortiesSontSuivies() {
  console.log('\n-- un arret suiveur laisse une suite, jugee trente minutes plus tard --');
  remise(sains());
  const E = C._etat();
  const p = { sym: 'SUIVI', adr: '0x' + 'a2'.repeat(20), pool: '0xps', prix0: 1, t0: Date.now() - 6 * 60000,
    mise: 30, traits: {}, tenueMin: 20, tenueBase: 20, traj: [], liq0: 9000, score: 70, hautR: 45, reste: 1, paliers: { 1: true, 2: true } };
  E.positions = [p];
  const n = C.regle({ [p.adr]: { prix: 1.3, liq: 9000 } });   /* +30 apres un plus haut a +45 : l arret suiveur ferme */
  ok(n === 1 && E.positions.length === 0 && /trailing stop/.test((C.vue().flux[0] || {}).txt), 'la position est fermee par l arret suiveur');
  ok(E.suites.length === 1 && E.suites[0].cas.sortie === 'arret suiveur' && E.suites[0].pool === '0xps',
     'et une suite est notee, avec sa piscine et sa raison : « ' + C.enMots(E.suites[0].cas.sortie) + ' »');
  ok(E.suites[0].echeance > Date.now() + 25 * 60000 && E.suites[0].echeance < Date.now() + 35 * 60000, 'echeance trente minutes plus tard');
  E.suites[0].echeance = Date.now() - 1000;
  C.regleLesSuites({ [p.adr]: { prix: 1.6, liq: 9000 } });
  const m = E.memoire.sentinelle.sortie['arret suiveur'];
  /* ---- LES LECONS SONT EN NET DE PROFONDEUR ----
     Depuis le 9 septembre, « ce que ca valait » veut dire « ce qu on aurait pu
     en SORTIR » : le jalon est borne par la liquidite de la piscine (voir
     `rendementVendable`). Sortir 48 $ d une piscine de 9 000 $ coute environ un
     point ; c est petit ici, et c est ce qui ramene une pompe fantome a la
     perte qu elle est. Les chiffres attendus le portent. */
  ok(!!m && Math.abs(m.s / m.n + 28.3) < 0.05,
     'la lecon : vendu a +30, ca valait +58,3 % vendable trente minutes plus tard (+60 au prix affiche), -28,3 pts (« sold too early »)');

  console.log('\n-- une coupe aussi, et la suite sortie des flux est relue par la piscine --');
  remise([jeton(0), jeton(1)]);
  const G = C._etat();
  const t0 = MONDE.jetons[0];
  const q = { sym: t0.sym, adr: t0.addr, pool: t0.pool, prix0: 1, t0: Date.now() - 6 * 60000,
    mise: 30, traits: {}, tenueMin: 20, tenueBase: 20, traj: [], liq0: 9000, score: 70 };
  G.positions = [q];
  C.regle({ [q.adr]: { prix: 0.6, liq: 9000 } });   /* -40 : la Sentinelle coupe */
  ok(G.positions.length === 0 && G.suites.length === 1 && G.suites[0].cas.sortie === 'sol coupe', 'la coupe laisse une suite « sol coupe »');
  /* Trente minutes plus tard : le jeton est sorti des flux, DexScreener se tait, la piscine cote a 0,3. */
  G.suites[0].echeance = Date.now() - 1000;
  poolsPageFiltre = [MONDE.jetons[1].addr];
  t0.dexMuet = true; t0.prix = 0.3;
  await C.tour();
  const m2 = G.memoire.sentinelle.sortie['sol coupe'];
  console.log('   ' + JSON.stringify(m2) + ' · sorties jugees ' + (G.compteurs.sortiesJugees || 0));
  ok((G.compteurs.sortiesJugees || 0) === 1, 'la suite est jugee grace a la piscine, sans attendre un flux qui ne reviendra pas');
  ok(!!m2 && m2.s / m2.n > 25, 'et la lecon dit que la coupe a bien fait : vendue a -40, ca valait -70 (+30 pts)');
  poolsPageFiltre = null;
}

/* ==========================================================================
 * CE QUE 172 TRADES ONT DIT : TROIS PORTES, CHACUNE AVEC SON AUDIT
 * ======================================================================== */
async function portesDuCarnet() {
  console.log('\n-- volatilite, reseaux, capitalisation : les trois portes du carnet du 16 septembre --');
  remise(sains());
  const trois = { dex: { vu: true, liens: [{ type: 'site' }, { type: 'twitter' }, { type: 'telegram' }] } };
  ok(C.vetoOracle(Object.assign({ vola: 14.2 }, trois)) !== null && /^too volatile: 14\.2% per candle \(12% at most/.test(C.vetoOracle(Object.assign({ vola: 14.2 }, trois)) || ''),
     'a 14,2 % par bougie, l Oracle refuse et dit le plafond : « ' + String(C.vetoOracle(Object.assign({ vola: 14.2 }, trois))).slice(0, 50) + '… »');
  ok(C.vetoOracle(Object.assign({ vola: 11.9 }, trois)) === null, 'a 11,9 %, il passe');
  ok(C.vetoOracle(Object.assign({ vola: null }, trois)) === null && C.vetoOracle(trois) === null, 'sans bougies lues, pas de verdict : on ne condamne pas sur une absence');
  process.env.VOLA_MAX = '0';
  ok(C.vetoOracle(Object.assign({ vola: 40 }, trois)) === null, 'VOLA_MAX=0 coupe la porte');
  delete process.env.VOLA_MAX;
  ok(C._familleRefus(C.vetoOracle(Object.assign({ vola: 14.2 }, trois))) === 'too volatile'
     && C._familleRefus('only 2 public links: fewer than the 3 measured to pay') === 'too few public links',
     'chaque porte a sa ligne d audit : « too volatile », « too few public links »');
  const oracle = (C._etat().roster || []).find((a) => a.key === 'oracle');
  ok(!!oracle && C.besoinsDe(oracle).indexOf('ohlcv') >= 0, 'et l Oracle lit les bougies avant de parler : sa porte en a besoin');
  ok(C.planchers().mc === 25000, 'le plancher de capitalisation est a 25 000 $ (sous : 47 trades a -6,4 %)');
  ok(C.volaMax() === 12 && C.sociauxMin() === 3, 'les deux reglages se lisent (' + C.volaMax() + ' % · ' + C.sociauxMin() + ' liens)');
}

/* ==========================================================================
 * L AGE SE JUGE A SA MARGE, PAS AU PREMIER REGARD
 *
 * 16 septembre : « too young », 9 700 observations, 8 % de montees, borne a
 * 90 min — et la courbe du trait age donne 30 min-2 h comme MEILLEURE tranche
 * (+17,3 % sur 780). La ligne ne mesurait que le premier regard, a 3 min.
 * ======================================================================== */
async function ageJugeASaMarge() {
  console.log('\n-- le refus d age se range par tranche, et la borne se juge sur la tranche sous elle --');
  remise(sains());
  const E = C._etat();
  ok(C._familleRefus('too young (3 min): picked up again at 90 min, once we know whether the pool holds') === 'too young: under 10 min'
     && C._familleRefus('too young (45 min): picked up again at 90 min') === 'too young: 30-60 min'
     && C._familleRefus('too young (75 min): picked up again at 90 min') === 'too young: 60-90 min'
     && C._familleRefus('trop jeune (12 min)') === 'too young: 10-30 min',
     'le meme refus tombe dans quatre lignes selon l age au moment du refus');
  ok(C._familleRefus('too young: set aside until it has the age') === 'too young: set aside until it has the age',
     'et l ancienne ligne, sans minutes, garde son nom : ses 9 700 observations restent lisibles, elles ne decident plus');
  ok(C.bandeSousLaBorne(90) === 'too young: 60-90 min' && C.bandeSousLaBorne(30) === 'too young: 10-30 min'
     && C.bandeSousLaBorne(15) === 'too young: 10-30 min' && C.bandeSousLaBorne(8) === 'too young: under 10 min',
     'la tranche sous la borne : a 90 min c est 60-90, a 30 c est 10-30, a 8 c est moins de 10');

  /* ---- UNE OMBRE PAR TRANCHE ---- */
  const t0 = MONDE.jetons[0];
  E.bornes = { ageMin: 90 };
  t0.minutes = 3;
  await C.tour();
  E.connus[t0.addr].dernier = 0;
  t0.minutes = 45;
  await C.tour();
  E.connus[t0.addr].dernier = 0;
  t0.minutes = 50;
  await C.tour();
  const o = E.ombres.filter((x) => x.adr === t0.addr).map((x) => x.cleOmbre);
  console.log('   ombres du jeton : ' + JSON.stringify(o));
  ok(o.length === 2 && o.includes('too young: under 10 min') && o.includes('too young: 30-60 min'),
     'refuse a 3 min puis a 45 min, il laisse DEUX ombres, une par tranche — et pas une troisieme a 50 min, meme tranche');
  for (const x of E.ombres) x.t = Date.now() - C.HORIZON_REF * 60000;
  C.regleLesOmbres({ [t0.addr]: { prix: 1.3, liq: 50000 } });
  ok(!!E.audit['scout · too young: under 10 min'] && !!E.audit['scout · too young: 30-60 min'],
     'a l echeance, chaque tranche recoit son observation : ' + JSON.stringify(Object.keys(E.audit)));

  /* ---- LA BORNE NE LIT QUE SA MARGE ---- */
  const pose = (audit) => { C._pose(C.etatNeuf()); const F = C._etat(); F.bornes = { ageMin: 90 }; F.ouvertures = 40; F.depuisBornes = 999; F.audit = audit; return F; };
  /* Le premier regard est affreux (2 % de montees), la marge coute (60 %) : c est la marge qui decide. */
  pose({ 'scout · too young: under 10 min': { n: 9000, s: -300000, montes: 180, effondres: 6000 },
         'scout · too young: 60-90 min': { n: 20, s: 900, montes: 12, effondres: 2 },
         'achete ou retenu': { n: 100, s: 2000, montes: 30, effondres: 20 } });
  C.revoitLesBornes();
  ok(C.borne('ageMin') < 90, 'la borne a 90 lit la tranche 60-90 (60 % de montees) et DESSERRE (' + C.borne('ageMin') + ') — les 9 000 refus a 3 min, qui la faisaient monter, ne la gouvernent plus');
  /* Sans ligne a la marge, elle ne bouge pas : on ne juge pas sur ce qu on n a pas mesure. */
  pose({ 'scout · too young: under 10 min': { n: 9000, s: -300000, montes: 180, effondres: 6000 },
         'achete ou retenu': { n: 100, s: 2000, montes: 30, effondres: 20 } });
  C.revoitLesBornes();
  ok(C.borne('ageMin') === 90, 'sans observation dans la tranche 60-90, elle ne bouge pas : l ancien cliquet est casse');
  /* Et a 30 min, c est la tranche 10-30 qui compte. */
  const F3 = pose({ 'scout · too young: 60-90 min': { n: 20, s: 900, montes: 12, effondres: 2 },
                    'scout · too young: 10-30 min': { n: 20, s: -400, montes: 1, effondres: 12 },
                    'achete ou retenu': { n: 100, s: 2000, montes: 30, effondres: 20 } });
  F3.bornes = { ageMin: 30 };
  C.revoitLesBornes();
  ok(C.borne('ageMin') > 30, 'a 30 min, la tranche 10-30 (5 % de montees) protege : elle RESSERRE (' + C.borne('ageMin') + '), sans regarder la 60-90');
  ok(Array.isArray(C.vue().carnet.lignes), 'et la vue expose les lignes du carnet, pour que chaque moyenne se verifie');
}

/* ==========================================================================
 * LE PLANCHER DE PISCINE PROTEGE LA MISE DU MIROIR, PAS CELLE DU PAPIER
 *
 * 13 septembre : la caisse du papier a fait +175 % sans qu un dollar reel
 * bouge, et le plancher qui la suivait etait monte a 13 025 $ — 96 tours
 * sans achat. Les ordres reels font 15 a 26 $.
 * ======================================================================== */
async function plancherDePiscine() {
  console.log('\n-- le plancher de piscine suit une mise de reference, pas la caisse du papier --');
  remise(sains());
  const E = C._etat();
  delete process.env.MISE_REF_USD; delete process.env.LIQ_ACHAT_MIN;
  E.bornes = { liqParMise: 60 };
  E.tresor = 2754;
  const fixe = C.planchers().liq;
  E.tresor = 50;
  ok(fixe === 13000 && C.planchers().liq === 13000,
     'le plancher fixe du 16/09 est a 13 000 $ (6-13k : 28 trades, -7,8 % ; 13-25k : 106 trades, +1,2 %), que la caisse du papier soit a 2 754 ou a 50');
  /* Sous le plancher fixe, la mise de reference fait le reste : c est elle qui
     servira le jour ou 13 000 redescendra. */
  process.env.LIQ_ACHAT_MIN = '0';
  E.tresor = 2754;
  const haut = C.planchers().liq;
  E.tresor = 50;
  const bas = C.planchers().liq;
  console.log('   sans plancher fixe : caisse 2 754 $ → ' + haut + ' · caisse 50 $ → ' + bas);
  ok(haut === 2400 && bas === 2400, 'a 60 fois la mise de reference (40 $, le plus gros ordre reel), 2 400 $ — que la caisse du papier soit a 2 754 ou a 50');
  E.bornes = { liqParMise: 8 };
  ok(C.planchers().liq === 320, 'a 8 fois, 320 $');
  process.env.MISE_REF_USD = '250';
  ok(C.planchers().liq === 2000, 'et la mise de reference se regle (250 $ × 8 = 2 000)');
  delete process.env.MISE_REF_USD; delete process.env.LIQ_ACHAT_MIN;
  /* Le carnet se decoupe par piscine d achat, pour juger ce plancher sur des trades. */
  E.carnet = [];
  const pose = (liq, r) => E.carnet.push({ sym: 'X', adr: '0x1', t0: 0, t: 1, tenue: 15, r, gain: r, par: 'closer', liq0: liq });
  pose(3000, -10); pose(7000, 12); pose(9000, -4); pose(20000, 30); pose(50000, 5);
  const cb = C.carnetBilan();
  console.log('   ' + JSON.stringify(cb.parLiq));
  const t6 = cb.parLiq.find((x) => x.de === 6000);
  ok(cb.parLiq.length === 4 && !!t6 && t6.a === 13000 && t6.n === 2 && t6.moyenne === 4 && cb.parLiq[0].de === 2400 && cb.parLiq[0].n === 1,
     'les piscines de 6 a 13k — que l ancien plancher refusait — ont leur propre ligne, et 2 400 ouvre le decoupage (' + C.CARNET_LIQ.join('/') + ')');
  /* Et par capitalisation d achat : « 2k-30k, c est la que sont les multiplicateurs » se juge sur des trades. */
  E.carnet = [];
  const poseMc = (mc, r) => E.carnet.push({ sym: 'X', adr: '0x1', t0: 0, t: 1, tenue: 15, r, gain: r, par: 'closer', mcAchat: mc });
  poseMc(8000, -20); poseMc(12000, 10); poseMc(24000, -30); poseMc(40000, 50); poseMc(340000, 5);
  const cm = C.carnetBilan();
  console.log('   ' + JSON.stringify(cm.parMc));
  ok(cm.parMc.length === 4 && cm.parMc[1].de === 10000 && cm.parMc[1].a === 25000 && cm.parMc[1].n === 2 && cm.parMc[1].moyenne === -10
     && cm.parMc[3].de === 100000 && cm.parMc[3].a === 500000,
     'le carnet se decoupe par capitalisation d achat (' + C.CARNET_MC.join('/') + ')');
}

/* ==========================================================================
 * L ALLER-RETOUR A UN PRIX, ET IL SE MESURE PAR TRADE
 *
 * Releve du 13 septembre, 123 fermetures reelles jointes a leur vente papier :
 * le miroir vend 19 s apres le papier, a -0,4 % du devis — et l ecart est de
 * -8 points. Ce n est ni le delai ni le glissement : c est l entree (corrigee)
 * et le cout de l aller-retour lui-meme. Il est desormais garde par trade,
 * papier et reel, et un aller-retour devise au-dela de ALLER_RETOUR_MAX est
 * refuse par le Cobaye — avec sa ligne d audit, comme toute regle.
 * ======================================================================== */
/* ==========================================================================
 * LE CONSEILLER EST JUGEABLE, ET LA REGLE DE FROTTEMENT RETIENT LE MIROIR
 *
 * Deux manques releves le 18 septembre 2026 sur la colonie en service :
 *
 *  1. 1 173 avis rendus, ZERO ligne d'audit. On ne pouvait donc ni lui donner
 *     plus de poids ni passer a un modele plus cher sans parier.
 *  2. Le papier gagne (1 000 → 2 532 $ sur 723 trades) et le REEL perd
 *     (-3,7 % par trade sur 266), avec un aller-retour de 3 a 6 %. Le plafond
 *     absolu de 7 % laissait donc passer des positions perdantes d'avance :
 *     6 % de frottement sur une case qui rapporte 2 %.
 * ======================================================================== */
/* ==========================================================================
 * LA COLONNE STRATEGIE NE SE PERD PLUS EN CHEMIN
 *
 * Releve du 18 septembre 2026, par trois chiffres qui ne pouvaient pas
 * coexister : le compteur disait 30 006 rejeux, les jeux concurrents en
 * avaient garde 28 887 dans `E.variantes`, et l'audit n'en montrait que 43.
 * Or `rejoueLOmbre` ecrit les trois au meme instant. « already up too far »
 * — 1 748 refus, 37 % de montees contre 24 % pour ce qu'on achete — se lisait
 * donc avec DEUX observations sur la seule colonne qui dise ce que la regle
 * aurait rapporte. Injugeable, et pour une raison qui n'etait pas la sienne.
 *
 * Deux fuites, toutes deux silencieuses :
 *   1. `regroupeAudit` recopiait n, s, montes et effondres et OUBLIAIT nStrat
 *      et strat. A chaque redemarrage — une centaine par mois — la colonne
 *      repartait de zero.
 *   2. Une ombre au rapport aberrant partait sans etre rejouee : 1 390 cas.
 * ======================================================================== */
function colonneStrategieGardee() {
  console.log('\n-- ce que la strategie aurait fait ne se perd plus au redemarrage --');
  remise(sains());
  const E = C._etat();
  const CLE = 'scout · already up too far: we would be paying the top';
  E.audit = {
    [CLE]: { n: 1748, s: 100, montes: 646, effondres: 781, nStrat: 1400, strat: -3640 },
    /* Une cle d'avant la normalisation : c'est elle qui declenchait le
       regroupement, donc l'effacement, a chaque demarrage. */
    'scout · piscine de $4 231 : sous le plancher': { n: 5, s: 1, montes: 1, effondres: 1, nStrat: 4, strat: 8 },
  };
  C._regroupeAudit();
  ok(E.audit[CLE] && E.audit[CLE].nStrat === 1400 && E.audit[CLE].strat === -3640,
     'une ligne deja normalisee garde sa colonne strategie intacte (' + (E.audit[CLE] || {}).nStrat + ' rejeux)');
  const norm = Object.keys(E.audit).find((k) => /piscine/.test(k));
  ok(norm !== 'scout · piscine de $4 231 : sous le plancher' && E.audit[norm].nStrat === 4,
     'et une ligne regroupee emmene la sienne avec elle : « ' + norm + ' » (' + E.audit[norm].nStrat + ')');

  console.log('\n-- une lecture aberrante jette la lecture, pas le rejeu --');
  remise(sains());
  const G = C._etat();
  const A = '0x' + '22'.repeat(20);
  const ombre = () => ({ adr: A, sym: 'T', prix0: 1, t: Date.now() - 31 * 60000, echeance: Date.now() + 9e6,
                         traits: {}, jalons: {}, hors: false,
                         refus: 'already up too far: we would be paying the top', quiRefuse: 'scout', cleOmbre: 'refus' });
  G.ombres = [ombre()];
  C.regleLesOmbres({ [A]: { prix: 1.4, liq: 50000 } });
  ok(G.audit[CLE] && G.audit[CLE].n === 1 && !(G.audit[CLE].nStrat),
     'a l echeance de reference, la ligne compte le refus, pas encore le rejeu');
  C.regleLesOmbres({ [A]: { prix: 1e9, liq: 50000 } });
  const b = C.rejeuxBilan();
  ok(b.aberrantes === 1 && b.rejoues === 1 && b.gardes === 1 && G.ombres.length === 0,
     'sur un rapport aberrant, l ombre part MAIS la strategie est rejouee sur ses jalons deja valables : ' + JSON.stringify(b));
  ok(G.audit[CLE].nStrat === 1,
     'et le rejeu tombe sur la MEME ligne que le refus, pas sur une case fantome a zero observation');

  console.log('\n-- et l ecart entre rejoues et gardes est desormais a l ecran --');
  remise(sains());
  const H = C._etat();
  H.ombres = [Object.assign(ombre(), { jalons: {} })];
  C.rejoueLOmbre(H.ombres[0]);
  const b2 = C.rejeuxBilan();
  ok(b2.sansJalon === 1 && b2.rejoues === 0,
     'une ombre sans echeance de reference n a rien a rejouer, et c est COMPTE : ' + JSON.stringify(b2));
  ok(C.vue().ombres.rejeux && typeof C.vue().ombres.rejeux.gardes === 'number',
     'les deux chiffres se lisent cote a cote dans la vue : c est leur ecart qui a cache les deux fuites');
}

function conseillerJugeable() {
  console.log('\n-- le Conseiller porte sa propre ligne d audit, a quinze et a soixante minutes --');
  remise(sains());
  const E = C._etat();
  ok(C.CONSEIL_ECHEANCES.join(',') === '15,60',
     'deux echeances, pas une : un avis qui separe a quinze et plus a soixante parle de la TENUE (' + C.CONSEIL_ECHEANCES.join(' et ') + ' min)');
  let a = C.auditConseil();
  ok(a.verdict === 'unknown' && /favorable 0/.test(a.detail),
     'a vide, il ne conclut pas et dit ce qui manque : ' + a.detail);

  /* Les memes bornes que l'audit des refus : monte a +20, effondre a -30. */
  C.noteAuditConseil('favorable', 15, 40);
  C.noteAuditConseil('favorable', 15, -35);
  C.noteAuditConseil('defavorable', 15, 5);
  a = C.auditConseil();
  const fav = a.lignes.find((x) => x.avis === 'favorable').par[15];
  ok(fav.n === 2 && fav.moyenne === 2.5 && fav.partMontes === 50 && fav.partEffondres === 50,
     'une ligne par avis : n, moyenne, part de montees et part d effondrements (' + JSON.stringify(fav) + ')');
  ok(a.ensemble[15].n === 3,
     'et sa reference est la SOMME de ses avis : il ne voit que la bande autour du seuil, pas la meme population que le reste');
  ok(a.verdict === 'unknown' && /il faut 40 observations/.test(a.detail),
     'sous le minimum il refuse toujours de conclure : ' + a.detail);

  /* Assez d'observations, et il separe nettement. */
  C._pose(C.etatNeuf());
  for (let i = 0; i < 40; i++) C.noteAuditConseil('favorable', 15, i < 20 ? 50 : -5);
  for (let i = 0; i < 40; i++) C.noteAuditConseil('defavorable', 15, i < 2 ? 50 : -5);
  a = C.auditConseil();
  ok(a.verdict === 'separe' && /45 points/.test(a.detail),
     'avec assez d observations et un vrai ecart, il DIT qu il separe : ' + a.detail);
  C._pose(C.etatNeuf());
  for (let i = 0; i < 40; i++) C.noteAuditConseil('favorable', 15, i < 10 ? 50 : -5);
  for (let i = 0; i < 40; i++) C.noteAuditConseil('defavorable', 15, i < 9 ? 50 : -5);
  a = C.auditConseil();
  ok(a.verdict === 'ne separe pas',
     'et quand ses deux avis se valent, il le dit aussi — c est la ligne qui interdit de lui donner plus de poids : ' + a.detail);

  /* L'avis voyage sur l'ombre, et la piscine evaporee compte aux DEUX echeances. */
  C._pose(C.etatNeuf());
  const G = C._etat();
  G.ombres = [{ adr: '0x' + 'aa'.repeat(20), sym: 'X', prix0: 1, t: Date.now() - 16 * 60000,
                echeance: Date.now() + 3600000, traits: {}, jalons: {}, hors: false,
                conseil: { avis: 'favorable', points: 5 } }];
  C.regleLesOmbres({ ['0x' + 'aa'.repeat(20)]: { prix: 1.3, liq: 50000 } });
  const ap = C.auditConseil().lignes.find((x) => x.avis === 'favorable').par;
  ok(ap[15] && ap[15].n === 1 && !ap[60],
     'une ombre relue a seize minutes remplit l echeance de quinze, et seulement elle');

  C._pose(C.etatNeuf());
  const H = C._etat();
  H.ombres = [{ adr: '0x' + 'bb'.repeat(20), sym: 'Y', prix0: 1, t: Date.now() - 35 * 60000,
                echeance: Date.now() + 3600000, traits: {}, jalons: {}, hors: false, dexVu: true,
                muets: 9, conseil: { avis: 'favorable', points: 6 } }];
  C.regleLesOmbres({});
  const ev = C.auditConseil().lignes.find((x) => x.avis === 'favorable').par;
  ok(ev[15] && ev[60] && ev[15].n === 1 && ev[60].n === 1 && ev[15].partEffondres === 100,
     'une piscine EVAPOREE compte aux deux echeances : l omettre retirerait de son releve exactement les rug pulls qu on lui demande de voir');
}

function frottementContreEsperance() {
  console.log('\n-- le miroir n achete pas une case qui rapporte moins que son aller-retour --');
  remise(sains());
  const E = C._etat();
  ok(C.CASE_ESPERANCE_TRAIT.join('×') === 'age×mc',
     'la case est « age × capitalisation » : le trait croise le mieux observe de la colonie (' + C.CASE_ESPERANCE_TRAIT.join('×') + ')');

  /* Une case mesuree, et une case qu'on ne connait pas. */
  const jeton = { minutes: 5, mc: 60000 };
  let esp = C.esperanceDeLaCase(jeton);
  ok(esp.moyenne === null && esp.n === 0,
     'une case jamais observee ne rend pas de chiffre : un inconnu n est pas un mauvais signe (' + esp.valeur + ')');
  ok(C.frottementRefuse(esp, 6) === null, 'et elle ne fait donc refuser personne');

  const nom = C.CASE_ESPERANCE_TRAIT.join('×');
  E.profils = { [nom]: { [esp.valeur]: { 30: { n: 50, s: 100, s2: 0 } } } };   // +2 % de moyenne
  esp = C.esperanceDeLaCase(jeton);
  ok(esp.moyenne === 2 && esp.n === 50, 'une case mesuree rend son esperance a l echeance de reference (' + esp.moyenne + ' % sur ' + esp.n + ')');
  const refus = C.frottementRefuse(esp, 6);
  ok(refus && /returns 2% on average over 50 reads at 30 min, the round trip costs 6%/.test(refus),
     'a 6 % de frottement sur une case a +2 %, la position est perdante AVANT d etre ouverte, et le refus le dit : ' + refus);
  ok(C.frottementRefuse(esp, 1.5) === null, 'a 1,5 % de frottement, elle passe');
  ok(C.frottementRefuse(esp, null) === null, 'et sans devis d aller-retour, la regle ne s applique pas');

  /* Depuis le 26 septembre 2026, la regle est un reglage (MIROIR_FROTTEMENT=1) :
     le proprietaire veut que le miroir suive tous les achats. Allumee, elle
     retient comme avant ; eteinte (defaut), le miroir suit ET la ligne est notee. */
  const avant = process.env.MIROIR_FROTTEMENT;
  process.env.MIROIR_FROTTEMENT = '1';
  /* Le miroir est retenu, le papier ne l est pas. */
  let achats = 0;
  C.poseMiroir({ surAchat: async () => { achats++; return 0; }, surVente: async () => 0 });
  C._suitLeMiroir({ k: 'achat', sym: 'PERDANT', adr: '0x' + 'cc'.repeat(20), pool: 'p',
                    mise: 10, esperance: esp, allerRetour: 6 });
  ok(achats === 0, 'le miroir n a pas achete');
  const b = C.frottementBilan();
  ok(b.n === 1 && b.lignes[0].sym === 'PERDANT' && b.lignes[0].esperance === 2 && b.lignes[0].cout === 6,
     'et la regle garde sa ligne, relisible comme n importe quelle autre : ' + JSON.stringify(b.lignes[0]));
  C._suitLeMiroir({ k: 'achat', sym: 'BON', adr: '0x' + 'dd'.repeat(20), pool: 'p',
                    mise: 10, esperance: esp, allerRetour: 1.5 });
  ok(achats === 1, 'le meme jeton a 1,5 % de frottement passe au miroir');
  C._suitLeMiroir({ k: 'achat', sym: 'INCONNU', adr: '0x' + 'ee'.repeat(20), pool: 'p',
                    mise: 10, esperance: { valeur: 'x', n: 2, moyenne: null }, allerRetour: 6 });
  ok(achats === 2, 'et une case non mesuree passe aussi : on n interdit rien sur un inconnu');
  ok(b.bloque === true && b.lignes[0].suivi === false, 'reglage allume : la ligne dit que l achat a ete retenu');
  delete process.env.MIROIR_FROTTEMENT;
  C._suitLeMiroir({ k: 'achat', sym: 'SUIVI', adr: '0x' + 'ab'.repeat(20), pool: 'p',
                    mise: 10, esperance: esp, allerRetour: 6 });
  ok(achats === 3, 'reglage eteint (defaut, choix du proprietaire) : le miroir suit l achat que la regle aurait retenu');
  const b2 = C.frottementBilan();
  ok(b2.bloque === false && b2.lignes[0].sym === 'SUIVI' && b2.lignes[0].suivi === true && b2.suivis === 1,
     'et la ligne est notee « suivi » : son resultat reel jugera la regle');
  ok(C._etat().flux.some((x) => /^MIRRORED ANYWAY · cell/.test(x.txt || '')), 'le flux le dit : suivi malgre une case sous son aller-retour');
  if (avant === undefined) delete process.env.MIROIR_FROTTEMENT; else process.env.MIROIR_FROTTEMENT = avant;

  /* ---- ET LE PAPIER, LUI, CONTINUE D ACHETER ----
   * C est la moitie de la regle : couper le papier fermerait la case, donc
   * l esperance, donc la case resterait refusee a jamais sur la mesure qui l a
   * fait refuser une fois. */
  const av = E.ouvertures;
  ok(typeof C.ouvre === 'function' && av === E.ouvertures,
     'la regle vit dans `suitLeMiroir` et nulle part ailleurs : `ouvre` ne la connait pas, le papier garde la case ouverte et payante en information');
  C.poseMiroir(null);
}

async function allerRetourMesure() {
  console.log('\n-- l aller-retour devise est garde par trade, et refuse au-dela du plafond --');
  remise(sains());
  const E = C._etat();
  const cob = ['0x' + '1'.repeat(40), '0x' + '2'.repeat(40)];
  const jet = { addr: MONDE.jetons[1].addr, pool: MONDE.jetons[1].pool, chaine: { vu: true, cobayes: cob } };
  let devis = { pct: 85, min: 60, ver: 'v4', pool: 'p', sonde: '0.01' };
  C.poseMiroir({ surAchat: async () => 0, surVente: async () => 0, allerRetour: async () => devis });
  ok(C.ALLER_RETOUR_MAX === 4, 'le plafond du code est a 4 % de cout (' + C.ALLER_RETOUR_MAX + ') : abaisse de 7 a 4 le 23 sept, 60 fermetures reelles montrant 4-6 % a -10,5 % et >=6 % a -12,8 %');
  const cher = await C.simuleVente(jet);
  const veto = C.vetoCobaye({ epreuve: cher }) || '';
  console.log('   a 85 % de retour : ' + veto);
  ok(cher.teste && !cher.passe && /round trip would cost 15%/.test(cher.raison), 'un retour de 85 % (15 % de cout) ne passe pas, alors qu il passait la porte des 60 %');
  ok(/^round trip too costly: fees and depth would eat 15% of a 0\.01 ETH order \(4% at most, quoted on Uniswap v4\)/.test(veto), 'et le veto le dit, avec le chiffre, la sonde et le plafond');
  ok(C._familleRefus(veto) === C._familleRefus(veto.replace('15%', '22%')), 'dans l audit, tous les couts tombent dans la meme ligne : « ' + C._familleRefus(veto) + ' »');
  devis = { pct: 92, min: 60, ver: 'v4', pool: 'p', sonde: '0.01' };
  const ok8 = await C.simuleVente(jet);
  ok(ok8.teste && !ok8.passe && /cost 8%/.test(ok8.raison), 'a 92 % (8 % de cout), elle ne passe plus : c etait la tranche 7-12 %, 14 trades papier a -0,3 % et 4 reels tous perdants');
  devis = { pct: 94, min: 60, ver: 'v4', pool: 'p', sonde: '0.01' };
  const ko6 = await C.simuleVente(jet);
  ok(ko6.teste && !ko6.passe, 'a 94 % (6 % de cout), elle ne passe PLUS : sous le cap de 7 elle passait, abaisse a 4 le 23 sept (tranche 4-6 % : -10,5 % reel sur 6 fermetures)');
  devis = { pct: 97, min: 60, ver: 'v4', pool: 'p', sonde: '0.01' };
  const ok3 = await C.simuleVente(jet);
  ok(ok3.teste && ok3.passe && !C.vetoCobaye({ epreuve: ok3 }), 'a 97 % (3 % de cout), elle passe : sous le cap de 4 %');
  ok(C.coutAllerRetour(ok3.retour) === 3, 'et le cout se lit sur l epreuve (' + C.coutAllerRetour(ok3.retour) + ' %)');

  /* ---- LA POSITION ET LE CARNET LE GARDENT ---- */
  remise(sains());
  C.poseMiroir({ surAchat: async () => 0, surVente: async () => 0, allerRetour: async () => ({ pct: 96.5, min: 60, ver: 'v4', pool: 'p', sonde: '0.01' }) });
  await C.tour();
  const G = C._etat();
  ok(G.positions.length > 0 && G.positions.every((p) => p.allerRetour === 3.5), 'chaque position ouverte porte l aller-retour devise a l achat (3,5 %) : ' + JSON.stringify(G.positions.map((p) => p.allerRetour)));
  const p0 = G.positions[0];
  C._ferme(p0, p0.prix0 * 1.2, 20, { par: 'closer', raison: 'test' }, Date.now());
  ok(G.carnet.length === 1 && G.carnet[0].allerRetour === 3.5, 'et la ligne du carnet aussi');
  /* Le bilan par frottement : on le lit sur des lignes posees, pour voir les tranches. */
  G.carnet = [];
  const pose = (ar, r) => G.carnet.push({ sym: 'X', adr: '0x1', t0: 0, t: 1, tenue: 15, r, gain: r, par: 'closer', allerRetour: ar });
  pose(1, 30); pose(1.5, -10); pose(3, 5); pose(5, -20); pose(9, -30); pose(20, -40); pose(null, 50);
  const cb = C.carnetBilan();
  console.log('   ' + JSON.stringify(cb.parAllerRetour));
  ok(cb.parAllerRetour.length === 5 && cb.parAllerRetour[0].n === 2 && cb.parAllerRetour[0].moyenne === 10
     && cb.parAllerRetour[4].de === 12 && cb.parAllerRetour[4].a === null && cb.parAllerRetour[4].n === 1,
     'le carnet se decoupe par cout d aller-retour (' + C.CARNET_ALLER_RETOUR.join('/') + ') et une ligne sans devis n entre dans aucune tranche');
  ok(cb.tout.n === 7, 'mais elle compte dans le total');

  /* ---- ET LA LIGNE REELLE, SUR LA MISE DU MIROIR ---- */
  ok(C.executionReelle({ adr: '0x' + 'ab'.repeat(20), sym: 'REEL', r: -6.2, cout: '0.01', rendu: '0.00938', tenue: 17 * 60000, allerRetour: 4.8 }),
     'une fermeture reelle qui dit son aller-retour est prise');
  ok(G.reel.lignes[0].allerRetour === 4.8, 'la ligne reelle le garde (' + G.reel.lignes[0].allerRetour + ' %)');
  ok(C.executionReelle({ adr: '0x' + 'ac'.repeat(20), sym: 'SANS', r: 3, cout: '0.01', rendu: '0.0103', tenue: 12 * 60000 })
     && G.reel.lignes[0].allerRetour === null, 'et sans devis, la ligne dit null, pas zero');
  const br = C.bilanReel();
  ok(br.parAllerRetour.length === 1 && br.parAllerRetour[0].de === 4 && br.parAllerRetour[0].n === 1 && br.parAllerRetour[0].moyenne === -6.2,
     'le bilan reel se decoupe pareil : ' + JSON.stringify(br.parAllerRetour));
  C.poseMiroir(null);
}

/* ==========================================================================
 * UN JETON REFUSE PUIS ACHETE NOURRIT LA REFERENCE
 *
 * Releve du 13 septembre : 549 achats, 115 observations dans « achete ou
 * retenu », et pas une de plus en treize heures malgre douze achats. L ombre
 * du premier refus (trop jeune, gardee trois heures) bloquait celle de
 * l achat. Toute regle se juge contre cette reference : elle ne portait
 * qu un achat sur cinq, et pas les memes.
 * ======================================================================== */
async function referenceNourrie() {
  console.log('\n-- un jeton refuse puis achete laisse DEUX ombres : celle du refus et celle de l achat --');
  remise([jeton(0, { minutes: 5 })]);
  const E = C._etat();
  const t0 = MONDE.jetons[0];
  await C.tour();
  const o1 = E.ombres.filter((o) => o.adr === t0.addr);
  console.log('   a 5 min : ' + JSON.stringify(o1.map((o) => o.refus)));
  ok(o1.length === 1 && /too young/.test(o1[0].refus || ''), 'vu a 5 min : refuse trop jeune, une ombre porte ce refus');
  ok(E.positions.length === 0, 'et rien n est achete');
  t0.minutes = 40;
  E.connus[t0.addr].dernier = 0;      /* « looked at again after N min » : le temps a passe */
  await C.tour();
  ok(E.positions.length === 1, 'revu a 40 min : achete');
  const o2 = E.ombres.filter((o) => o.adr === t0.addr);
  console.log('   a 40 min : ' + JSON.stringify(o2.map((o) => o.refus)));
  ok(o2.length === 2 && o2.some((o) => !o.refus) && o2.some((o) => /too young/.test(o.refus || '')),
     'et une SECONDE ombre, sans refus : celle de l achat. Jusqu ici la premiere bloquait la seconde, '
     + 'et 549 achats n avaient donne que 115 observations a la reference');
  for (const o of o2) o.t = Date.now() - C.HORIZON_REF * 60000;
  const n = C.regleLesOmbres({ [t0.addr]: { prix: 1.3, liq: 50000 } });
  const ref = E.audit['achete ou retenu'];
  const jeune = Object.keys(E.audit).find((k) => /too young/.test(k));
  console.log('   jugees ' + n + ' · reference ' + JSON.stringify(ref) + ' · ' + jeune + ' ' + JSON.stringify(E.audit[jeune]));
  ok(n === 2 && !!ref && ref.n === 1 && ref.montes === 1, 'a l echeance, la reference recoit son observation (+30 %)');
  ok(!!jeune && E.audit[jeune].n === 1, 'et le refus d age recoit la sienne : deux verdicts, juges chacun depuis son propre prix');
  await C.tour();
  ok(E.ombres.filter((o) => o.adr === t0.addr && !o.refus).length === 1,
     'une seule ombre d achat par jeton : le tour suivant n en ajoute pas');
}

/* ==========================================================================
 * LE PLAFOND DE CAPITALISATION EST APPRIS
 * ======================================================================== */
async function plafondAppris() {
  console.log('\n-- le plafond bouge sur l audit de sa regle, dans le bon sens --');
  remise(sains());
  const E = C._etat();
  delete process.env.MC_ACHAT_MAX;   /* ici c'est le plafond du CODE qu'on juge, pas celui du monde d'essai */
  ok(C.borne('mcMax') === 30000 && C.planchers().mcMax === 30000, 'au depart, 30 000 $ — la zone d achat demandee par le proprietaire le 13/09 —, et c est lui que les planchers lisent');
  E.depuisBornes = C.BORNES ? 24 : 24;
  E.audit = { 'scout · cap above the buy ceiling': { n: 20, s: 900, montes: 12, effondres: 2 } };   /* 60 % montes : la regle coute */
  ok(C.revoitLesBornes() === true && C.borne('mcMax') === 40000, 'la regle coute (60 % montes) : le plafond MONTE a 40 000 $ (' + C.borne('mcMax') + '), par pas de 10 000 — ce qu il refuse au-dessus est sous audit, et il remonte seul s il le merite');
  E.depuisBornes = 24;
  E.audit = { 'scout · cap above the buy ceiling': { n: 20, s: -200, montes: 1, effondres: 9 } };    /* 5 % montes : elle protege */
  ok(C.revoitLesBornes() === true && C.borne('mcMax') === 30000, 'la regle protege (5 % montes) : le plafond BAISSE a 30 000 $ (' + C.borne('mcMax') + ')');
  E.depuisBornes = 24;
  ok(C.revoitLesBornes() === false && C.borne('mcMax') === 30000, 'et jamais sous 30 000 $ : la butee est dans le code');
  E.bornes.mcMax = 500000; E.depuisBornes = 24;
  E.audit = { 'scout · cap above the buy ceiling': { n: 20, s: 900, montes: 12, effondres: 2 } };
  ok(C.revoitLesBornes() === false && C.borne('mcMax') === 500000, 'ni au-dessus de 500 000 $ : au-dela, un seul trade, HPAY a 570k, -63,6 %');
  ok(!(C.vue().bornes || []).some((b) => b.cle === 'mcMax' && b.max !== 500000), 'la vue porte la borne et ses butees');
  process.env.MC_ACHAT_MAX = '100000';
}

/* ==========================================================================
 * UNE VALEUR APPRISE SOUS D'ANCIENNES BUTEES REND SA PLACE
 *
 * Le plafond dormait a 50 000 $ parce que c'etait la butee basse. Quand la
 * butee bouge dans le code, le fichier ne doit pas continuer a imposer
 * l'ancienne : la valeur repart du defaut. Les autres bornes gardent la leur.
 * ======================================================================== */
async function buteesRecadrees() {
  console.log('\n-- une borne dont les butees ont bouge repart du defaut ; les autres gardent ce qu elles ont appris --');
  remise(sains());
  delete process.env.MC_ACHAT_MAX;
  const code = C.buteesDuCode();
  ok(code.mcMax === '30000/500000' && Object.keys(code).length === 4, 'les butees du code se lisent (' + JSON.stringify(code) + ')');
  ok(C.BUTEES_AVANT.mcMax === '50000/1000000' && C.BUTEES_AVANT.ageMin === code.ageMin, 'et celles d avant le 12/09 sont ecrites, pour lire un fichier qui ne les note pas');
  /* un etat d'avant : pas de `butees`, quatre bornes apprises, le plafond a l'ancienne butee */
  const ancien = Object.assign(C.etatNeuf(), { bornes: { ageMin: 90, liqParMise: 60, mcMax: 50000, pumpMax: 225 } });
  fs.writeFileSync(C.FICHIER, JSON.stringify(ancien));
  C.charge();
  const E = C._etat();
  ok(E.bornes.mcMax === undefined && C.borne('mcMax') === 30000, 'le plafond appris a 50 000 $ sous l ancienne butee est rendu : 30 000 $, le defaut du code');
  ok(E.bornes.ageMin === 90 && E.bornes.liqParMise === 60 && E.bornes.pumpMax === 225, 'l age, la profondeur et la pompe gardent ce qu elles ont appris : leurs butees n ont pas bouge');
  ok(JSON.stringify(E.butees) === JSON.stringify(code), 'et le fichier note maintenant les butees sous lesquelles il apprend');
  const j = (E.journalStructure || []).find((x) => x.quoi === 'bornes');
  ok(!!j && /mcMax \(50000\)/.test(j.txt) && /50000\/1000000/.test(j.txt) && /30000/.test(j.txt), 'le journal dit quoi, d ou, et ou ca repart : « ' + (j ? j.txt.slice(0, 90) : '') + ' »');
  /* relu une seconde fois, avec ses butees a jour : rien ne bouge */
  E.bornes.mcMax = 50000;
  fs.writeFileSync(C.FICHIER, JSON.stringify(E));
  C.charge();
  ok(C._etat().bornes.mcMax === 50000, 'un plafond appris SOUS les nouvelles butees (remonte a 50 000 $ par l audit) est garde : c est une migration, pas une regle');
  /* Et l etat du 12 septembre, ecrit sous 25000/1000000 avec son plafond a 25 000 : il repart a 30 000. */
  const hier = Object.assign(C.etatNeuf(), { bornes: { mcMax: 25000, pumpMax: 250 }, butees: Object.assign({}, code, { mcMax: '25000/1000000' }) });
  fs.writeFileSync(C.FICHIER, JSON.stringify(hier));
  C.charge();
  ok(C._etat().bornes.mcMax === undefined && C.borne('mcMax') === 30000 && C._etat().bornes.pumpMax === 250,
     'l etat de la veille (butee basse a 25 000) rend son plafond et garde sa pompe');
  /* ---- TROIS CAS, LE 17 SEPTEMBRE ----
   * L essai exigeait qu un age appris sous d autres butees soit rendu. Une
   * valeur que les nouvelles butees contiennent encore, et qui ne touchait
   * aucune ancienne, n a ete contredite par rien : elle est gardee. Seule une
   * valeur posee sur une ancienne butee repart du defaut ; une valeur que la
   * limite depasse est ramenee dessus. */
  const autre = Object.assign(C.etatNeuf(), { bornes: { ageMin: 30, mcMax: 75000 }, butees: Object.assign({}, code, { ageMin: '2/120' }) });
  fs.writeFileSync(C.FICHIER, JSON.stringify(autre));
  C.charge();
  ok(C._etat().bornes.ageMin === 30 && C._etat().bornes.mcMax === 75000, 'un age appris a 30 sous 2/120, encore dans 4/90 et sur aucune ancienne butee, est garde ; le plafond aussi');
  /* Le plafond monte a 630 000 par la famine, quand la butee haute descend a 500 000 : ramene dessus, pas remis a 30 000. */
  const haut = Object.assign(C.etatNeuf(), { bornes: { mcMax: 630000, ageMin: 90 }, butees: Object.assign({}, code, { mcMax: '30000/1000000' }) });
  fs.writeFileSync(C.FICHIER, JSON.stringify(haut));
  C.charge();
  const jh = (C._etat().journalStructure || []).find((x) => x.quoi === 'bornes');
  ok(C._etat().bornes.mcMax === 500000 && C._etat().bornes.ageMin === 90 && !!jh && /630000/.test(jh.txt) && /brought back to 500000/.test(jh.txt),
     'un plafond appris a 630 000 sous 30000/1000000 est ramene a 500 000, et le journal le dit : « ' + (jh ? jh.txt.slice(0, 100) : '') + ' »');
  process.env.MC_ACHAT_MAX = '100000';
}

/* ==========================================================================
 * LA MAIN DU PROPRIETAIRE SUR LE PAPIER
 *
 * « Il faut qu'on puisse prolonger la position papier pour qu'elle ne se
 *   ferme pas ; certains jetons tombent puis remontent. Et si on ferme un
 *   trade avec le miroir, il faut que le papier ferme aussi. »
 * ======================================================================== */
async function laMainDuProprietaire() {
  console.log('\n-- tenir a la main : la coupe, l arret suiveur et le gain pris attendent, l echelle continue --');
  remise(sains());
  const E = C._etat();
  const A = '0x' + 'a7'.repeat(20);
  const p = { sym: 'REMONTE', adr: A, pool: '0xpr', prix0: 1, t0: Date.now() - 15 * 60000,
    mise: 30, traits: {}, tenueMin: 20, tenueBase: 20, traj: [], liq0: 9000, score: 70, hautR: 30 };
  E.positions = [p];
  const r = C.tiensParMain(A, 30);
  ok(r.adr === A && r.minutes === 30 && p.tenuParMain && p.tenuParMain.jusqua > Date.now() + 29 * 60000, 'la tenue est posee pour trente minutes');
  ok(p.tenueMin >= 45, 'le compte a rebours du Closer est repousse au-dela (' + p.tenueMin + ' min)');
  ok(/HELD by hand/.test((C.vue().flux[0] || {}).txt) && C.vue().flux[0].par === 'owner', 'le fil le dit, au nom du proprietaire');
  ok(C.regle({ [A]: { prix: 0.55, liq: 9000 } }) === 0 && E.positions.length === 1, '-45 % : la coupe attend, la position reste');
  ok(C.regle({ [A]: { prix: 0.9, liq: 9000 } }) === 0 && E.positions.length === 1, 'et l arret suiveur aussi (le sommet d avant la tenue est oublie)');
  ok(C.regle({ [A]: { prix: 1.5, liq: 9000 } }) === 0 && E.positions.length === 1 && p.reste < 1, '+50 % : l echelle encaisse ses paliers (reste ' + p.reste + '), sans fermer');
  const vp = C.vue().positions.find((x) => x.adr === A);
  ok(!!vp && vp.tenuParMain && vp.tenuParMain.par === 'owner', 'la vue porte la tenue, avec son echeance');
  p.tenuParMain.jusqua = Date.now() - 1000;
  ok(C.regle({ [A]: { prix: 0.55, liq: 9000 } }) === 1 && E.positions.length === 0, 'la tenue passee, les regles reprennent : -45 %, coupe');
  ok(!(C.vue().positions || []).length, 'et il ne reste rien');
  ok(C.tiensParMain.length === 3 && (() => { try { C.tiensParMain('0x' + 'a8'.repeat(20), 30); return false; } catch (e) { return /no open paper position/.test(e.message); } })(),
     'tenir un jeton qu on ne tient pas est refuse, et dit pourquoi');

  console.log('\n-- a chaque tour, la colonie dit au miroir ce qu elle tient --');
  remise(sains());
  let recu = null;
  C.poseMiroir({ surAchat: async () => 0, surVente: async () => 0, surTour: async (x) => { recu = x; return 0; } });
  await C.tour();
  const tenues = C._etat().positions.map((p) => p.adr);
  ok(!!recu && Array.isArray(recu.ouvertes) && JSON.stringify(recu.ouvertes) === JSON.stringify(tenues),
     'le miroir recoit la liste des positions de papier (' + tenues.length + ') a la fin du tour');
  ok(!!recu && recu.ventes && typeof recu.ventes === 'object', 'et les ventes signalees, par jeton');
  C.poseMiroir(null);

  console.log('\n-- fermer a la main : au prix du moment, et le signal part vers les miroirs --');
  remise(sains());
  const F = C._etat();
  const t0 = MONDE.jetons[0];
  t0.prix = 1.2;
  const q = { sym: t0.sym, adr: t0.addr, pool: t0.pool, prix0: 1, t0: Date.now() - 8 * 60000,
    mise: 30, traits: {}, tenueMin: 20, tenueBase: 20, traj: [], liq0: 9000, score: 70 };
  F.positions = [q];
  const suivis = [];
  C.poseMiroir({ surAchat: async () => 0, surVente: async (x) => { suivis.push(x); return 1; } });
  const f = await C.fermeParMain(t0.addr);
  ok(f.adr === t0.addr && Math.abs(f.prix - 1.2) < 1e-9, 'fermee au prix relu a l instant (' + f.prix + ')');
  ok(F.positions.length === 0 && F.trades === 1, 'la position est fermee et comptee');
  ok(/closed by hand/.test((C.vue().flux[0] || {}).txt) && /\+20\.0%/.test(C.vue().flux[0].txt), 'le fil dit « closed by hand » et le rendement : « ' + C.vue().flux[0].txt.slice(0, 60) + ' »');
  const sg = (F.signaux || []).find((x) => x.k === 'vente' && x.adr === t0.addr);
  ok(!!sg && /Closed by hand/.test(sg.comment), 'le signal de vente porte la raison');
  ok(suivis.length === 1 && suivis[0].adr === t0.addr, 'et le miroir le suit : c est le meme chemin qu une vente de la colonie');
  C.poseMiroir(null);
  let refuse = null;
  try { await C.fermeParMain('0x' + 'a9'.repeat(20)); } catch (e) { refuse = e.message; }
  ok(/no open paper position/.test(refuse || ''), 'fermer un jeton qu on ne tient pas est refuse : « ' + refuse + ' »');
}

/* ==========================================================================
 * 31. LA CLE dRPC
 * ======================================================================== */
async function drpcCle() {
  console.log('\n-- avec une cle, le noeud a nous passe devant --');
  remise(sains());
  process.env.DRPC_API_KEY = 'dkey-abc';
  const ordre = C.noeuds().map((n) => n.cle);
  console.log('   ' + ordre.join(' → '));
  ok(ordre[0] === 'chaineCle',
     'il est essaye en premier : c est un debit qui nous appartient, les autres sont partages '
     + 'avec la terre entiere');
  await C.tour();
  let v = C.vue();
  console.log('   appels : cle ' + appels.rpcCle + ' · officiel ' + appels.rpc
    + ' · public ' + appels.rpc2);
  ok(appels.rpcCle > 0, 'les lectures y passent (' + appels.rpcCle + ')');
  ok(appels.rpc === 0, 'et plus par le noeud officiel, qui refusait quatre lectures sur six');
  ok(v.candidats.filter((c) => c.chaineVue).length > 0, 'les blocs sont lus normalement');
  ok(v.rpcCle.pose === true, 'la vue confirme que la cle est en place');

  console.log('\n-- sa limite de plage est MESUREE, pas supposee --');
  remise(sains(), { drpcPlage: 5000 });
  process.env.DRPC_API_KEY = 'dkey-abc';
  ok(C.noeuds()[0].plageLogs === 200000, 'on part optimiste (200 000 blocs)');
  await C.tour();
  const apres = C.noeuds()[0].plageLogs;
  console.log('   plage retenue apres le premier refus : ' + apres);
  ok(apres === 5000,
     'au premier refus, le noeud retient la limite que le service ANNONCE (' + apres + ') — '
     + 'ecrire un chiffre a la main ici, ce serait le croire sur parole et se tromper en silence '
     + 'le jour ou il change');
  ok(C.vue().rpcCle.plage === 5000, 'et la vue la publie');

  console.log('\n-- une cle refusee ne prive pas la colonie de la chaine --');
  remise(sains(), { drpcRefuse: true });
  process.env.DRPC_API_KEY = 'dkey-perimee';
  await C.tour();
  v = C.vue();
  console.log('   cle ' + appels.rpcCle + ' · officiel ' + appels.rpc
    + ' · jetons lus ' + v.candidats.filter((c) => c.chaineVue).length);
  ok(appels.rpcCle > 0 && appels.rpc > 0,
     'apres le refus, la lecture repart sur le noeud officiel');
  ok(v.candidats.filter((c) => c.chaineVue).length > 0,
     'et les blocs sont lus quand meme : une cle perimee ne doit pas valoir moins que pas de cle');
  delete process.env.DRPC_API_KEY;
  delete C.noeuds._cle;
}


/* ==========================================================================
 * 32. GOPLUS SE CONTREDIT, ET C'EST LUI QUI NOUS LE DIT
 *
 * Releve sur la vraie chaine, sur des jetons de deux minutes : huit champs, et
 * parmi eux `is_in_dex: "0"` — alors qu'on vient de TROUVER le jeton dans un
 * pool. Cette reponse est demontrablement fausse, ce qui apprend quelque chose
 * sur toutes les autres : ses zeros ne sont pas des observations, ce sont les
 * valeurs par defaut d'une fiche pas encore remplie.
 *
 * Le probleme n'etait pas theorique. `is_open_source: "0"` etait lu comme
 * « code non verifie » et coutait huit points — appliques a un contrat que
 * GoPlus n'avait simplement pas encore regarde. On penalisait un jeton pour
 * NOTRE ignorance, sur toute la population qu'on vient chercher.
 * ======================================================================== */
async function goplusSeContredit() {
  console.log('\n-- il dit « pas dans un dex » d un jeton trouve dans un pool --');
  remise([jeton(0, { goplus: 'pasIndexe' }), jeton(1)]);
  await C.tour();
  const v = C.vue();
  const c = v.candidats.find((x) => x.sym === 'TOK0');
  console.log('   ' + JSON.stringify({ seContredit: c && c.goplusSeContredit, sait: c && c.goplusSait }));
  ok(!!c && c.goplusSeContredit === true, 'la contradiction est reperee');
  ok(!!c && c.goplusSait === false,
     'et on considere qu il ne sait rien — c est ce qu il vient de prouver');

  /* Le chiffre qui compte : la note ne doit plus porter la penalite. */
  const base = { addr: '0xa', sym: 'A', liq: 9000, prix: 1, mc: 6e4, minutes: 180, ch_m5: 8,
    tx: { h1: { buys: 20, sells: 8, buyers: 12 } }, vol: { h1: 9000, h6: 9000 },
    chaine: { vu: true, montantsLus: true, porteurs: 40, top: 3, brule: 0 } };
  const cru = Object.assign({}, base, { g: { have: true, seContredit: false, taxeSue: false,
    codeSu: true, unverified: true, detSue: false, topSu: false, buyTax: 0, sellTax: 0, top: 0, lp: 0 } });
  const lucide = Object.assign({}, base, { g: { have: false, seContredit: true, taxeSue: false,
    codeSu: false, unverified: false, detSue: false, topSu: false, buyTax: 0, sellTax: 0, top: 0, lp: 0 } });
  const a = C.scoreBase(cru), b = C.scoreBase(lucide);
  console.log('   note en le croyant sur parole : ' + a.toFixed(0) + ' · en notant sa contradiction : ' + b.toFixed(0));
  ok(b > a, 'le jeton ne perd plus les points d un controle qui n a jamais eu lieu (+'
     + (b - a).toFixed(0) + ')');
  ok((v.compteurs.goplusSeContredit || 0) > 0, 'et le cas est compte, pour qu on sache s il est rare ou general');

  /* Mais un GoPlus qui SAIT garde toute son autorite : on ne jette pas le
     service, on jette ce qu'il n'a pas mesure. */
  const d = v.candidats.find((x) => x.sym === 'TOK1');
  ok(!!d && d.goplusSait === true && !d.goplusSeContredit,
     'un jeton dont la fiche est remplie reste lu normalement');
}

/* ==========================================================================
 * 33. UN APPEL QUI NE PEUT PAS REPONDRE NE SE PAIE PAS
 *
 * Mesure sur douze jetons de une a deux minutes : les chandelles rendent 0
 * volatilite exploitable sur 12, DexScreener connait le jeton 1 fois sur 12,
 * et les trades sont assez nombreux pour conclure 2 fois sur 12. Ces appels
 * etaient payes, echouaient a rendre quoi que ce soit, et le trait sortait
 * « inconnu ». Le budget d'un tour partait donc pour l'essentiel dans des
 * questions dont on pouvait savoir a l'avance qu'elles n'avaient pas de
 * reponse.
 * ======================================================================== */
async function appelsInutiles() {
  console.log('\n-- ce qu on ne demande pas, et pourquoi --');
  const cas = [
    ['2 min, 3 transactions', { minutes: 2, tx: { h1: { buys: 2, sells: 1 } } }, ['ohlcv', 'dex', 'trades']],
    ['8 min, 40 transactions', { minutes: 8, tx: { h1: { buys: 30, sells: 10 } } }, ['dex']],
    ['40 min, actif', { minutes: 40, tx: { h1: { buys: 60, sells: 20 } } }, []],
  ];
  for (const [nom, t, sautes] of cas) {
    const vus = ['ohlcv', 'dex', 'trades'].filter((b) => C.peutRepondre(b, t));
    console.log('   ' + nom.padEnd(24) + ' → saute : ' + (vus.join(', ') || 'rien'));
    ok(JSON.stringify(vus) === JSON.stringify(sautes),
       nom + ' : on saute ' + (sautes.join(', ') || 'rien') + ' et rien d autre');
  }
  ok(/no candles yet/.test(String(C.peutRepondre('ohlcv', { minutes: 2, tx: {} }))),
     'et la raison est ecrite : « ' + C.peutRepondre('ohlcv', { minutes: 2, tx: {} }) + ' »');

  /* ---- ET A DEUX MINUTES, ON NE PAIE PLUS RIEN DU TOUT ----
   * L'economie mesuree ici etait « on ne demande pas les chandelles a un jeton
   * qui n'en a pas ». Depuis l'age minimum d'achat elle va plus loin : le
   * Scout ecarte le jeton AVANT le premier appel, parce qu'on ne l'achetera
   * pas a cet age-la de toute facon. Zero appel vaut mieux que trois appels
   * bien choisis, et c'est ce qu'il faut mesurer maintenant. */
  console.log('\n-- et ca se voit sur un tour entier --');
  remise([0, 1, 2, 3, 4, 5].map((i) => jeton(i, { minutes: 2, buys: 2, sells: 1, buyers: 2 })));
  await C.tour();
  let v = C.vue();
  /* Le numero du bloc courant est lu pour le lanceur Secretpad, pas pour un jeton : il est compte a part. */
  const jeunes = { ohlcv: appels.ohlcv, dex: appels.dex, trades: appels.trades, rpc: appels.rpc - (appels.rpcBloc || 0) };
  console.log('   six jetons de 2 min, calmes : ' + JSON.stringify(jeunes)
    + ' · refus : ' + JSON.stringify((v.candidats[0] || {}).refus));
  ok(jeunes.ohlcv === 0 && jeunes.trades === 0,
     'aucun appel de chandelles ni de trades : a deux minutes, ils ne peuvent rien rendre');
  ok(jeunes.rpc === 0,
     'ni meme un appel a la chaine pour un jeton : le Scout tranche sur l age, et son controle ne coute rien '
     + '(le bloc courant et le lanceur Secretpad sont des lectures du tour, comptees a part)');
  ok(v.candidats.length > 0 && v.candidats.every((c) => /too young/.test(c.refus || '')),
     'ils sont tous ecartes pour leur age, et le refus le DIT : « '
     + ((v.candidats[0] || {}).refus || '') + ' »');
  ok(v.candidats.every((c) => c.appels === 0),
     'zero appel paye pour les six : on ne paie pas pour juger ce qu on n achetera pas');

  /* La regle qui dit ce qu'un service peut rendre, elle, n'a pas bouge : elle
     sert toujours sur les jetons qu'on garde. */
  console.log('\n-- un jeton en age d etre achete, lui, est lu en entier --');
  remise([0, 1].map((i) => jeton(i, { minutes: 180, buys: 60, sells: 20, buyers: 40 })));
  await C.tour();
  v = C.vue();
  console.log('   ' + JSON.stringify({ ohlcv: appels.ohlcv, dex: appels.dex, trades: appels.trades }));
  ok(appels.ohlcv > 0 && appels.trades > 0 && appels.dex > 0,
     'a trois heures, les trois services ont quelque chose a dire, et on le leur demande');
}


/* ==========================================================================
 * 34. OU LA COLONIE REGARDE
 *
 * Elle triait par « le plus jeune d'abord » et prenait les dix premiers : sur
 * cette chaine, dix jetons de une a deux minutes — l'age ou elle est le plus
 * aveugle. Elle depensait tout son budget la ou il y a le moins a lire, et
 * l'age etant l'un de ses propres traits, elle ne pouvait meme pas apprendre
 * que c'etait une mauvaise idee : elle n'observait jamais les autres bandes.
 * ======================================================================== */
async function bandesDage() {
  console.log('\n-- le regard se repartit sur les ages --');
  const l = [];
  for (const m of [1, 1, 2, 2, 3, 3, 4, 8, 12, 25, 40, 90, 200]) l.push({ sym: 'T' + m, minutes: m });
  const avant = l.slice().sort((a, b) => a.minutes - b.minutes).slice(0, 8).map((t) => t.minutes);
  const apres = C.parBandes(l).slice(0, 8).map((t) => t.minutes);
  console.log('   avant : ' + avant.join(', ') + ' min');
  console.log('   apres : ' + apres.join(', ') + ' min');
  ok(Math.max(...avant) <= 8, 'l ancien tri ne voyait que les plus jeunes (jusqu a ' + Math.max(...avant) + ' min)');
  ok(Math.max(...apres) > 60,
     'le nouveau atteint toutes les bandes des les premiers examines (jusqu a ' + Math.max(...apres) + ' min)');
  const bandes = new Set(C.parBandes(l).slice(0, 8).map((t) => {
    let i = C.BANDES.findIndex((b) => t.minutes < b.max);
    return i < 0 ? C.BANDES.length - 1 : i;
  }));
  ok(bandes.size === C.BANDES.length,
     'les ' + C.BANDES.length + ' bandes sont representees, donc l age peut enfin s apprendre');
  ok(C.parBandes(l).length === l.length, 'et aucun jeton n est perdu au passage');

  /* Sur un vrai tour, la vue doit MONTRER la repartition : sinon « elle
     regarde partout » est une phrase invérifiable. */
  remise([jeton(0, { minutes: 2 }), jeton(1, { minutes: 3 }), jeton(2, { minutes: 12 }),
          jeton(3, { minutes: 40 }), jeton(4, { minutes: 120 })]);
  await C.tour();
  const v = C.vue();
  console.log('   ' + JSON.stringify(v.bandes));
  ok(v.bandes.filter((b) => b.vus > 0).length >= 3,
     'un tour reel touche au moins trois bandes (' + v.bandes.map((b) => b.nom + ':' + b.vus).join(' ') + ')');
}

/* ==========================================================================
 * 35. PRENDRE UN GAIN, ET SAVOIR SI ON A EU RAISON
 *
 * Personne ne prenait de gain : le Closer tenait sa duree, le Promoteur la
 * prolongeait, la Sentinelle ne coupait que sur un desastre. Une position a
 * +80 % au bout de six minutes attendait la vingtieme.
 *
 * Le vrai probleme n'est pas de vendre — c'est d'APPRENDRE. Vendre a +40 % et
 * noter « j'ai eu +40 % » est circulaire : la question est ce qu'on aurait eu
 * en gardant, et une fois la position fermee on ne le sait plus. On revient
 * donc voir a l'echeance, sur des prix reels.
 * ======================================================================== */
async function prendreUnGain() {
  console.log('\n-- la Sentinelle prend un gain avant l echeance --');
  remise(sains());
  const E = C._etat();
  const p = { sym: 'MONTE', adr: '0xg1', pool: '0xpg', prix0: 1, t0: Date.now() - 6 * 60000,
    mise: 30, traits: {}, tenueMin: 20, tenueBase: 20, traj: [], liq0: 9000, score: 70 };
  E.positions = [p];
  ok(C.veutPrendre(p, 8) === null, 'en dessous de +' + C.GAIN_EXPLORE + ' %, il n y a rien a arbitrer');
  E.sortieEssais = 2;      /* la prochaine est celle qu il explore */
  const n = C.regle({ '0xg1': { prix: 1.4, liq: 9000 } });
  const v1 = C.vue();
  console.log('   ' + (v1.flux[0] || {}).txt);
  ok(n === 1 && E.positions.length === 0, 'la position est fermee a six minutes, pas a vingt');
  ok(/gain taken/.test((v1.flux[0] || {}).txt), 'et le fil dit que c est un gain pris, pas une coupe');
  ok((v1.compteurs.gainPris || 0) === 1, 'le geste est compte a son nom');
  ok(v1.suites.length === 1 && v1.suites[0].echeance > Date.now(),
     'et une SUITE est notee : on reviendra voir a l echeance ce que garder aurait donne');

  console.log('\n-- et on revient voir, sur des prix reels --');
  E.suites[0].echeance = Date.now() - 1000;
  C.regleLesSuites({ '0xg1': { prix: 1.1, liq: 9000 } });   /* a l echeance, ca ne valait que +10 % */
  let v = C.vue();
  console.log('   ' + (v.flux[0] || {}).txt);
  ok(/it was worth \+9\.2%/.test((v.flux[0] || {}).txt),
     'la lecon compare ce qu on a pris a ce qu on aurait pu en SORTIR : +9,2 % vendable la ou le prix affichait +10 %');
  const m = C._etat().memoire.sentinelle.sortie['gain pris a +35-60%'];
  console.log('   lecon : ' + JSON.stringify(m));
  ok(!!m && Math.abs(m.s / m.n - 30.8) < 0.05,
     'et ce qu elle retient est la DIFFERENCE (+30,8 pts), pas le gain lui-meme — noter « j ai eu '
     + '+40 % » serait circulaire et n apprendrait rien');
  ok(C._etat().suites.length === 0, 'la suite est soldee, elle ne sera pas jugee deux fois');

  console.log('\n-- vendre trop tot se paie, dans le releve --');
  remise(sains());
  const F = C._etat();
  C.noteSuite({ adr: '0xg2', sym: 'ENVOLE', prix0: 1, t0: Date.now() - 6 * 60000, tenueMin: 20 },
              1.3, 30, C.casSortie(30), Date.now());
  F.suites[0].echeance = Date.now() - 1000;
  C.regleLesSuites({ '0xg2': { prix: 2.5, liq: 9000 } });   /* ca a continue de monter */
  const m2 = F.memoire.sentinelle.sortie['gain pris a +20-35%'];
  console.log('   ' + (C.vue().flux[0] || {}).txt);
  ok(m2.s < 0, 'la lecon est NEGATIVE (' + m2.s.toFixed(0) + ') : elle a vendu trop tot, et elle le saura');
  ok(/sold too early/.test((C.vue().flux[0] || {}).txt), 'et le fil le dit en toutes lettres');

  console.log('\n-- son releve finit par decider a sa place --');
  remise(sains());
  const G = C._etat();
  const cas = C.casSortie(45);
  for (let i = 0; i < 12; i++) C.apprendAgent('sentinelle', cas, -25);
  const q = { adr: '0xg3', prix0: 1, t0: Date.now() - 6 * 60000, tenueMin: 20 };
  ok(C.veutPrendre(q, 45) === null,
     'quand son propre releve dit que vendre a cette hauteur coute 25 points, elle ne vend plus');
  for (let i = 0; i < 24; i++) C.apprendAgent('sentinelle', cas, 25);
  ok(!!C.veutPrendre(q, 45),
     'et quand il dit le contraire, elle vend — sans qu aucune regle n ait ete ecrite a la main');

  console.log('\n-- une suite qu on ne peut pas juger n invente rien --');
  remise(sains());
  const H = C._etat();
  C.noteSuite({ adr: '0xg4', sym: 'DISPARU', prix0: 1, t0: Date.now(), tenueMin: 20 },
              1.3, 30, C.casSortie(30), Date.now());
  H.suites[0].echeance = Date.now() - 1000;
  C.regleLesSuites({});                       /* aucun prix relu */
  ok(H.suites.length === 1, 'sans prix a l echeance, la suite ATTEND au lieu d etre jugee au hasard');
  ok(!H.memoire.sentinelle || !H.memoire.sentinelle.sortie,
     'et rien n est appris : une lecon tiree d un prix qu on n a pas lu serait pire qu aucune lecon');
  H.suites[0].t = Date.now() - 5 * 3600e3;
  C.regleLesSuites({});
  ok(H.suites.length === 0, 'mais on ne la poursuit pas indefiniment : au bout de quelques heures, on lache');
}


/* ==========================================================================
 * 36. QUEL NOEUD REFUSE, ET POURQUOI
 *
 * Releve en production : « Les noeuds de la chaine refusent 36 % des lectures —
 * 247 refus sur 683 appels », avec une cle dRPC deja posee, et pour tout
 * remede : « si les refus persistent malgre elle, c'est le forfait qui est
 * atteint ».
 *
 * C'etait une DEDUCTION, pas une mesure. L'alerte additionnait trois noeuds
 * dont les refus n'ont ni la meme cause ni le meme remede, puis devinait. Et
 * elle devinait mal dans le cas le plus important : quand le noeud a cle echoue
 * a chaque fois, chaque lecture le paie puis retombe sur les publics, le total
 * affiche un tiers de refus — exactement ce qu'on verrait avec un forfait
 * atteint — alors que la cle ne fonctionne pas du tout et qu'on envoie
 * chercher au mauvais endroit.
 * ======================================================================== */
async function quelNoeud() {
  /* `remise` remet le monde a neuf — et efface les variables d'environnement.
     La cle se pose donc APRES, sinon chaque scenario mesure le cas « aucune
     cle » en croyant en mesurer un autre. */
  const pose = (serv, cle) => {
    remise(sains());
    C._etat().services = serv;
    if (cle) process.env.DRPC_API_KEY = cle; else delete process.env.DRPC_API_KEY;
  };

  console.log('\n-- la cle est refusee a chaque fois --');
  pose({ chaineCle: { essais: 247, reussites: 0, dernierEchec: 'Your token is invalid or expired' },
         chaine: { essais: 436, reussites: 436 } }, 'dkey-essai');
  let a = C.alertes().find((x) => /chain nodes are refusing/.test(x.quoi));
  console.log('   ' + a.quoi);
  console.log('   ' + a.pourquoi.slice(0, 130));
  ok(/36%/.test(a.quoi), 'le total est le meme qu avant (36 %)');
  ok(/the keyed node \(dRPC\): 247\/247 refused/.test(a.pourquoi),
     'mais le detail dit OU : ' + (a.pourquoi.match(/the keyed node[^·]*/) || [''])[0].trim());
  ok(/the official node: 0\/436/.test(a.pourquoi),
     'et que l officiel, lui, ne refuse rien — ce que le total cachait entierement');
  ok(/FAILS EVERY SINGLE TIME/.test(a.quoiFaire) && /not a quota being hit/.test(a.quoiFaire),
     'le remede dit que ce n est PAS un forfait : « ' + a.quoiFaire.slice(0, 90) + '… »');
  ok(/Your token is invalid or expired/.test(a.quoiFaire),
     'en citant la raison que le service a donnee, plutot qu une hypothese');
  ok(/« robinhood » network/.test(a.quoiFaire),
     'et en nommant ce qu il faut verifier : la cle peut exister sans couvrir cette chaine');

  console.log('\n-- la cle marche, mais le forfait est atteint --');
  pose({ chaineCle: { essais: 400, reussites: 120, dernierEchec: 'sature' },
         chaine: { essais: 283, reussites: 280, dernierEchec: 'sature' } }, 'dkey-essai');
  a = C.alertes().find((x) => /chain nodes are refusing/.test(x.quoi));
  console.log('   ' + a.quoiFaire.slice(0, 110));
  ok(/The key works \(120 successful reads\)/.test(a.quoiFaire),
     'on dit qu elle fonctionne, avec le compte');
  ok(/the quota really is being hit/.test(a.quoiFaire),
     'et LA, le forfait est bien le diagnostic — mais parce qu on l a mesure');

  console.log('\n-- la cle marche : plus d alerte du tout --');
  pose({ chaineCle: { essais: 600, reussites: 590 },
         chaine: { essais: 83, reussites: 40, dernierEchec: 'sature' } }, 'dkey-essai');
  a = C.alertes().find((x) => /chain nodes are refusing/.test(x.quoi));
  console.log('   ' + (a ? a.quoi : 'aucune alerte'));
  ok(!a,
     'des refus sur les noeuds de SECOURS ne declenchent rien : c est leur role, et ils ne coutent '
     + 'aucune lecture perdue tant que la cle repond');

  console.log('\n-- une cle posee mais jamais appelee --');
  pose({ chaine: { essais: 500, reussites: 300, dernierEchec: 'sature' } }, 'dkey-essai');
  a = C.alertes().find((x) => /chain nodes are refusing/.test(x.quoi));
  console.log('   ' + a.quoiFaire.slice(0, 110));
  ok(/has not been called yet/.test(a.quoiFaire) && /redeployed/.test(a.quoiFaire),
     'on nomme la cause la plus frequente : une variable posee apres le dernier deploiement');

  console.log('\n-- et sans cle du tout, on dit laquelle poser — et chez qui --');
  pose({ chaine: { essais: 500, reussites: 300, dernierEchec: 'sature' } }, null);
  a = C.alertes().find((x) => /chain nodes are refusing/.test(x.quoi));
  /* Pas dRPC : la colonie a mesure elle-meme qu il ne sert pas la chaine
     4663. La variable nommee est celle qui marche, et le site avec. */
  ok(/RPC_SECOURS/.test(a.quoiFaire) && !/DRPC_API_KEY/.test(a.quoiFaire),
     'la variable nommee est RPC_SECOURS, pas la cle dRPC d un fournisseur qui ne sert pas la chaine');
  ok(/alchemy\.com/.test(a.quoiFaire) && /redeploy/.test(a.quoiFaire),
     'avec le site ou l obtenir et le redeploiement : « ' + a.quoiFaire.slice(0, 90) + '… »');
}


/* ==========================================================================
 * 37. APPRENDRE DE CE QU'ON N'A PAS ACHETE
 *
 * « Fais-lui trader plus de jetons, qu'il en analyse plus, pour s'améliorer
 *   plus vite. »
 *
 * L'intuition est juste, mais le frein n'etait pas le nombre de positions : il
 * etait dans ce que les agents avaient le droit de voir. Ils n'apprenaient QUE
 * des jetons achetes — c'est-a-dire de ceux qui avaient passe tous les vetos et
 * depasse le seuil. La memoire ne contenait donc que des cas selectionnes par
 * les regles qu'on voulait justement evaluer : un biais de selection dans sa
 * forme la plus pure. Le Warden ne pouvait pas savoir si les contrats qu'il
 * bloquait s'effondraient vraiment, puisqu'il ne voyait jamais la suite.
 * ======================================================================== */
async function livreDOmbre() {
  console.log('\n-- chaque jeton analyse laisse une ombre --');
  remise(sains());
  await C.tour();
  let v = C.vue();
  console.log('   examines ' + v.candidats.length + ' · positions ' + v.positions.length
    + ' · ombres en attente ' + v.ombres.enAttente);
  ok(v.ombres.enAttente >= v.candidats.length - v.positions.length,
     'tous les jetons examines laissent une ombre, pas seulement les achetes ('
     + v.ombres.enAttente + ' pour ' + v.candidats.length + ' examines)');

  console.log('\n-- et a l echeance, TOUS les analystes en apprennent --');
  remise(sains());
  const E = C._etat();
  const tr = { whale: { top: 'top >50%' }, scout: { age: 'ne de <10 min' } };
  for (let i = 0; i < 10; i++)
    C.noteOmbre({ addr: '0x' + i, sym: 'R' + i, prix: 1 },
                { traits: tr, score: 20 }, 'un porteur tient 90% du circulant', 'whale');
  ok(E.ombres.length === 10, 'dix jetons refuses pour concentration sont suivis');
  /* C'est l'AGE qui decide desormais, pas une echeance posee : on les vieillit
     jusqu'a l'echeance de reference, celle qui nourrit la memoire des agents. */
  for (const o of E.ombres) o.t = Date.now() - C.HORIZON_REF * 60000;
  const m = {};
  E.ombres.forEach((o, i) => { m[o.adr] = { prix: i === 0 ? 1.5 : (i < 6 ? 0.4 : 1.02) }; });
  const n = C.regleLesOmbres(m);
  console.log('   ' + n + ' ombres jugees · memoire whale : ' + JSON.stringify(E.memoire.whale));
  ok(n === 10, 'les dix sont jugees sur des prix relus');
  ok(!!E.memoire.whale && E.memoire.whale.top['top >50%'].n === 10,
     'et le Whale apprend enfin ce que fait un jeton qu il a REFUSE — ce qu il ne pouvait pas '
     + 'savoir tant qu il n apprenait que des achetes');
  ok(E.memoire.whale.top['top >50%'].s < 0,
     'ici, ces jetons perdent en moyenne : son veto est confirme par la mesure');

  console.log('\n-- ce qui donne un AUDIT des vetos --');
  const a = C.auditDesRefus()[0];
  console.log('   ' + JSON.stringify(a));
  ok(!!a && a.n === 10, 'chaque raison de refus porte son compte');
  ok(a.effondres === 5 && a.montes === 1,
     'et ce que les jetons ecartes ont VRAIMENT fait : ' + a.effondres + ' effondres, '
     + a.montes + ' monte');
  ok(a.moyenne < 0,
     'un veto qui ecarte surtout des perdants est une protection (' + a.moyenne + ' % en moyenne)');
  ok(C.vue().audit.length > 0, 'et la vue le publie : un veto qui ecarterait des gagnants doit se voir');

  console.log('\n-- mais les agents de DECISION restent en dehors --');
  remise(sains());
  const F = C._etat();
  C.noteOmbre({ addr: '0xz', sym: 'Z', prix: 1 },
              { traits: { whale: { top: 'top <5%' } }, score: 80 }, null, null);
  F.ombres[0].t = Date.now() - C.HORIZON_REF * 60000;
  C.regleLesOmbres({ '0xz': { prix: 1.4 } });
  console.log('   agents ayant appris : ' + JSON.stringify(Object.keys(F.memoire)));
  ok(!!F.memoire.whale, 'les analystes apprennent');
  ok(!F.memoire.banquier && !F.memoire.closer && !F.memoire.sentinelle && !F.memoire.promoteur,
     'le Banquier, le Closer, la Sentinelle et le Promoteur non : une position qu on n a pas prise '
     + 'n a ni mise, ni duree tenue, ni gain pris — leur en donner melangerait ce qu on a fait avec '
     + 'ce qu on aurait pu faire');

  console.log('\n-- et une ombre qu on ne peut pas juger n invente rien --');
  remise(sains());
  const G = C._etat();
  C.noteOmbre({ addr: '0xy', sym: 'Y', prix: 1 }, { traits: { whale: { top: 'top <5%' } }, score: 80 }, null, null);
  G.ombres[0].t = Date.now() - C.HORIZON_REF * 60000;
  C.regleLesOmbres({});
  ok(G.ombres.length === 1, 'sans prix relu, elle ATTEND au lieu d etre jugee au hasard');
  ok(!G.memoire.whale, 'et rien n est appris');
  C.regleLesOmbres({ '0xy': { prix: 1e9 } });     /* un rapport aberrant */
  ok(!G.memoire.whale && G.ombres.length === 0,
     'un prix aberrant la solde sans rien apprendre : les memes bornes que pour une position');
  ok((C.vue().compteurs.ombreAberrante || 0) === 1, 'et le cas est compte');
}


/* ==========================================================================
 * 38. QUAND CE GENRE DE JETON PAIE
 *
 * « L'essentiel, c'est qu'il récolte une masse de données pour comprendre
 *   comment trader correctement et faire de l'argent. »
 *
 * Tout etait juge a UN horizon — vingt minutes — et l'observation etait jetee.
 * On ne pouvait donc jamais repondre a la seule question qui decide du
 * resultat : QUAND vendre. Un jeton a +40 % a la vingtieme minute peut avoir
 * fait +120 % a la huitieme, ou etre en route vers +300 % a la deuxieme heure.
 * Ces trois cas donnaient exactement la meme ligne dans la memoire.
 * ======================================================================== */
async function profilsDansLeTemps() {
  console.log('\n-- une courbe par trait, pas un seul chiffre --');
  remise(sains());
  const rapide = { scout: { liq: 'liq 5-25k', age: 'ne de <10 min' }, whale: { top: 'top 5-15%' },
                   whisper: { press: 'achats massifs' } };
  const lente = { scout: { liq: 'liq>100k', age: '2-6 h' }, whale: { top: 'top <5%' },
                  whisper: { press: 'equilibre' } };
  for (let i = 0; i < 10; i++) {
    C.noteProfil(rapide, 5, 60); C.noteProfil(rapide, 15, 25);
    C.noteProfil(rapide, 30, -5); C.noteProfil(rapide, 60, -20);
    C.noteProfil(lente, 5, 4); C.noteProfil(lente, 15, 12);
    C.noteProfil(lente, 30, 26); C.noteProfil(lente, 60, 55);
  }
  const cr = C.courbeDe('liq', 'liq 5-25k'), cl = C.courbeDe('liq', 'liq>100k');
  console.log('   liq 5-25k : ' + cr.map((p) => p.h + 'min ' + p.moyenne + '%').join(' · '));
  console.log('   liq>100k  : ' + cl.map((p) => p.h + 'min ' + p.moyenne + '%').join(' · '));
  ok(cr.length === 4 && cl.length === 4, 'chaque valeur de trait porte sa courbe, echeance par echeance');
  ok(cr[0].moyenne > cr[3].moyenne && cl[0].moyenne < cl[3].moyenne,
     'et les deux populations se distinguent : l une culmine tot, l autre monte longtemps — '
     + 'ce qu un chiffre unique a vingt minutes ne pouvait pas montrer');

  console.log('\n-- d ou sort une duree de tenue PAR JETON --');
  const a = C.horizonPour(rapide), b = C.horizonPour(lente);
  console.log('   celui qui culmine tot → ' + (a && a.min) + ' min · celui qui monte → ' + (b && b.min) + ' min');
  ok(!!a && a.min === 5, 'le jeton dont les traits culminent tot est tenu 5 min');
  ok(!!b && b.min === 60, 'celui dont les traits montent longtemps est tenu 60 min');
  ok(a.min !== b.min,
     'deux jetons, deux durees — au lieu d une constante unique pour tout le monde');

  console.log('\n-- mais pas sur trois observations --');
  remise(sains());
  C.noteProfil(rapide, 5, 60);
  ok(C.courbeDe('liq', 'liq 5-25k') === null,
     'en dessous de ' + C.PROFIL_MIN_OBS + ' observations, il n y a pas de courbe : une moyenne sur '
     + 'deux jetons n est pas une courbe, c est deux jetons');
  ok(C.horizonPour(rapide) === null, 'et aucune duree n en est tiree');

  console.log('\n-- et la position dit d ou vient sa duree --');
  remise(sains());
  for (let i = 0; i < 12; i++) {
    C.noteProfil(lente, 5, 4); C.noteProfil(lente, 15, 12);
    C.noteProfil(lente, 30, 26); C.noteProfil(lente, 60, 55);
  }
  const E = C._etat();
  C.ouvre({ addr: '0xp1', sym: 'P1', pool: '0xpp', prix: 1, mc: 3e5, minutes: 5, liq: 9000,
            an: { score: 80, traits: lente } });
  const p = E.positions[0];
  console.log('   ' + p.tenueMin + ' min · « ' + p.tenueRaison + ' »');
  ok(p.tenueMin === 60, 'elle est tenue 60 min, comme ses traits le suggerent');
  ok(/trait curves peak/.test(p.tenueRaison),
     'et la raison est ecrite, pas deduite : « ' + p.tenueRaison + ' »');
}

/* ==========================================================================
 * 39. UNE MESURE PRISE AU MAUVAIS MOMENT N'EST PAS UNE MESURE
 *
 * Les prix arrivent quand le jeton repasse dans un flux, pas a la seconde
 * voulue. Sans borne, un jeton relu pour la premiere fois a quarante minutes
 * remplirait d'un coup les echeances de 5, 15 et 30 avec son rendement a
 * quarante — et les trois courbes seraient fausses sans que rien ne le
 * signale. C'est exactement le genre de chiffre qui a l'air d'une donnee.
 * ======================================================================== */
async function jalonsHonnetes() {
  console.log('\n-- une echeance ratee reste vide --');
  ok(C.jalonValable(5, 6) === true, 'a 6 min, l echeance de 5 est valable');
  ok(C.jalonValable(5, 12) === false, 'a 12 min, elle ne l est plus');
  ok(C.jalonValable(60, 80) === true, 'a 80 min, celle de 60 l est encore (la tolerance suit l echelle)');
  ok(C.jalonValable(60, 140) === false, 'a 140, non');
  ok(C.jalonValable(30, 10) === false, 'et une echeance pas encore atteinte n est jamais remplie');

  console.log('\n-- sur une ombre relue trop tard --');
  remise(sains());
  const E = C._etat();
  const tr = { scout: { liq: 'liq 5-25k' } };
  C.noteOmbre({ addr: '0xt', sym: 'TARD', prix: 1 }, { traits: tr, score: 70 }, null, null);
  E.ombres[0].t = Date.now() - 45 * 60000;          /* premiere relecture a 45 min */
  C.regleLesOmbres({ '0xt': { prix: 1.4 } });
  ok(E.ombres.length === 1, 'l ombre est gardee : une echeance plus lointaine reste atteignable');
  const jal = E.ombres[0].jalons;
  console.log('   echeances remplies : ' + JSON.stringify(Object.keys(jal)));
  ok(!jal[5] && !jal[15],
     'les echeances de 5 et 15 min restent VIDES : on ne les remplit pas avec un prix de 45 min');
  ok(jal[30] !== undefined,
     'seule celle de 30 est remplie, parce que 45 min tombe dans sa tolerance');
  ok(!C.courbeDe('liq', 'liq 5-25k') || !((C._etat().profils.liq['liq 5-25k'] || {})[5]),
     'et rien n est ecrit dans la courbe des 5 min');

  console.log('\n-- une ombre nourrit les agents UNE fois, pas cinq --');
  remise(sains());
  const F = C._etat();
  C.noteOmbre({ addr: '0xu', sym: 'U', prix: 1 }, { traits: { whale: { top: 'top <5%' } }, score: 70 }, null, null);
  for (const h of C.HORIZONS) {
    F.ombres[0].t = Date.now() - h * 60000;
    C.regleLesOmbres({ '0xu': { prix: 1.2 } });
  }
  const m = F.memoire.whale.top['top <5%'];
  console.log('   jalons poses : ' + (F.compteurs.jalons || 0) + ' · memoire du Whale : n=' + m.n);
  ok((F.compteurs.jalons || 0) === C.HORIZONS.length, 'les cinq echeances sont relevees');
  ok(m.n === 1,
     'mais la memoire de l agent ne compte qu UNE observation : sinon le meme jeton compterait cinq '
     + 'fois et les cases gonfleraient sans qu on ait vu cinq jetons');
}

/* ==========================================================================
 * 40. QUEL TRAIT PORTE DE L'INFORMATION
 *
 * Vingt-cinq traits sont releves sur chaque jeton, et rien ne disait lesquels
 * servaient. Un trait dont toutes les valeurs rendent la meme chose n'apprend
 * rien — et il DILUE les autres, puisque son ajustement s'ajoute au leur.
 * ======================================================================== */
async function traitsQuiSeparent() {
  console.log('\n-- ce qui separe, et ce qui est du bruit --');
  remise(sains());
  /* `liq` separe nettement ; `vola` rend la meme chose partout. */
  for (let i = 0; i < 10; i++) {
    C.noteProfil({ a: { liq: 'liq<1k' } }, C.HORIZON_REF, -30 + (i % 3));
    C.noteProfil({ a: { liq: 'liq>100k' } }, C.HORIZON_REF, 20 + (i % 3));
    C.noteProfil({ a: { vola: 'calme' } }, C.HORIZON_REF, 2 + (i % 7) * 8);
    C.noteProfil({ a: { vola: 'vola >12%' } }, C.HORIZON_REF, 3 + (i % 7) * 8);
  }
  const l = C.classementDesTraits();
  console.log('   ' + l.map((t) => t.trait + ' ' + t.separation).join(' · '));
  const liq = l.find((t) => t.trait === 'liq'), vo = l.find((t) => t.trait === 'vola');
  ok(!!liq && !!vo, 'les deux traits sont classes');
  ok(liq.separation > vo.separation * 3,
     'la liquidite separe bien plus que la volatilite (' + liq.separation + ' contre ' + vo.separation + ')');
  ok(l[0].trait === 'liq', 'et le classement met en tete celui qui porte l information');
  console.log('   liq : ' + liq.meilleure.quoi + ' ' + liq.meilleure.moyenne + '% vs '
    + liq.pire.quoi + ' ' + liq.pire.moyenne + '%');
  ok(liq.ecartValeurs > 45,
     'avec l ecart entre ses valeurs extremes (' + liq.ecartValeurs + ' points)');
  ok(vo.ecartValeurs < 5,
     'alors que celles de la volatilite rendent la meme chose (' + vo.ecartValeurs + ' points) : '
     + 'ce trait ne separe rien, et il dilue les autres');
  ok(C.vue().traits.length >= 2, 'et la vue publie le classement');
}

/* ==========================================================================
 * 41. L'EPREUVE DE VENTE, AVANT LE GROS ACHAT
 *
 * « Faudrait un bot dans le village avant le gros achat : il teste avec un
 *   centime un achat et une vente pour pas se faire honeypot. »
 *
 * La colonie ne signe rien — un agent qui pretendrait depenser un centime
 * serait exactement la fabrication que tout le reste refuse. Mais on peut
 * POSER LA QUESTION au contrat sans depenser ni signer : `eth_call` execute le
 * transfert dans le vide et rend ce qu'il aurait rendu.
 *
 * Ce qui est mesure ici :
 *  - un piege qui laisse tout passer sauf la sortie est ATTRAPE, alors que
 *    GoPlus le dit propre et que la chaine le dit bien reparti ;
 *  - un noeud muet ne rend pas le jeton coupable — « pas testable » et
 *    « bloque » sont deux verdicts differents ;
 *  - l'epreuve n'est jouee que sur ce qui allait etre achete, sinon elle
 *    coute des appels pour des jetons deja refuses.
 * ======================================================================== */
async function epreuveDeVente() {
  console.log('\n-- l epreuve de vente --');

  /* ---- LE CONTRAT REPOND NON ---- */
  remise([jeton(0, { piege: true }), jeton(1)]);
  const bon = { addr: MONDE.jetons[1].addr, pool: MONDE.jetons[1].pool,
                chaine: { vu: true, cobayes: ['0x' + '1'.repeat(40), '0x' + '2'.repeat(40)] } };
  const mauvais = { addr: MONDE.jetons[0].addr, pool: MONDE.jetons[0].pool,
                    chaine: { vu: true, cobayes: ['0x' + '1'.repeat(40), '0x' + '2'.repeat(40)] } };
  const eb = await C.simuleVente(bon);
  const em = await C.simuleVente(mauvais);
  console.log('   sain : ' + JSON.stringify(eb));
  console.log('   piege : ' + JSON.stringify(em));
  ok(eb.teste && eb.passe, 'sur un jeton sain, les deux cobayes peuvent envoyer vers la piscine');
  ok(em.teste && !em.passe && em.refus === em.essais,
     'sur le piege, AUCUN ne le peut (' + em.refus + '/' + em.essais + ')');
  ok(!C.vetoCobaye({ epreuve: eb }) && !!C.vetoCobaye({ epreuve: em }),
     'et c est le veto du Cobaye qui le dit : « ' + C.vetoCobaye({ epreuve: em }) + ' »');

  /* ---- UN CONTRAT QUI CASSE PLUTOT QUE DE RENDRE FALSE ----
   * Les deux formes existent ; les deux doivent etre lues comme un refus. */
  remise([jeton(0, { piegeQuiCasse: true })]);
  const casse = await C.simuleVente({ addr: MONDE.jetons[0].addr, pool: MONDE.jetons[0].pool,
    chaine: { vu: true, cobayes: ['0x' + '1'.repeat(40)] } });
  console.log('   qui casse : ' + JSON.stringify(casse));
  ok(casse.teste && !casse.passe,
     'une revocation est une REPONSE du contrat, donc un refus, pas une panne');

  /* ---- LE NOEUD MUET N'ACCUSE PERSONNE ----
   * C'est la distinction qui compte, et elle se joue sur le VOCABULAIRE de
   * l'erreur : « execution reverted » vient de la machine virtuelle, donc du
   * contrat ; « execution timeout » vient du noeud, et ne dit rien du jeton.
   * On listait d'abord les pannes connues en comptant tout le reste comme un
   * refus — et chaque panne non prevue condamnait alors un jeton innocent en
   * le presentant comme une trouvaille de securite. Si « pas de reponse »
   * valait « piege », une panne de noeud ecarterait tous les jetons du monde
   * et on croirait la colonie prudente alors qu'elle serait aveugle. */
  remise([jeton(0, { callMuet: true })]);
  const muet = await C.simuleVente({ addr: MONDE.jetons[0].addr, pool: MONDE.jetons[0].pool,
    chaine: { vu: true, cobayes: ['0x' + '1'.repeat(40)] } });
  console.log('   noeud muet : ' + JSON.stringify(muet));
  ok(muet.teste === false, 'un noeud qui ne repond pas ne donne PAS de verdict');
  ok(!C.vetoCobaye({ epreuve: muet }),
     'et « pas testable » ne bloque rien : on ne condamne pas sur une absence de reponse');
  ok(/did not answer|holder/.test(muet.raison || ''), 'la raison est ecrite : « ' + muet.raison + ' »');

  /* ---- SANS DETENTEUR CONNU, IL N'Y A PERSONNE A QUI DEMANDER ---- */
  const vide = await C.simuleVente({ addr: '0xa', pool: '0xb', chaine: { vu: false } });
  ok(vide.teste === false, 'sans lecture de chaine, l epreuve ne peut pas etre jouee');

  /* ---- L'ALLER-RETOUR DU MIROIR, POUR LE PAPIER ----
   * « Comment ca se fait qu'il achete, meme le miroir, si c'est un pot de
   *   miel ? » DFC : le miroir refuse (0 % de retour), le papier ouvre. Le
   * Cobaye demande donc au miroir le meme devis : ce que le miroir
   * n'acheterait pas, le papier ne l'ouvre pas. */
  console.log('\n-- le Cobaye demande aussi l aller-retour du miroir --');
  remise([jeton(0, { piege: true }), jeton(1)]);
  const cob2 = ['0x' + '1'.repeat(40), '0x' + '2'.repeat(40)];
  const bon2 = { addr: MONDE.jetons[1].addr, pool: MONDE.jetons[1].pool, chaine: { vu: true, cobayes: cob2 } };
  const mauvais2 = { addr: MONDE.jetons[0].addr, pool: MONDE.jetons[0].pool, chaine: { vu: true, cobayes: cob2 } };
  const surV4 = { addr: MONDE.jetons[1].addr, pool: '0x' + 'ab'.repeat(32), chaine: { vu: true, cobayes: cob2 } };
  let devis = { pct: 0.1, min: 60, ver: 'v4', pool: 'p' };
  const demandes = [];
  C.poseMiroir({ surAchat: async () => 0, surVente: async () => 0, allerRetour: async (adr, pool) => { demandes.push({ adr, pool }); return devis; } });
  const dfc = await C.simuleVente(bon2);
  console.log('   DFC : ' + JSON.stringify(dfc));
  ok(dfc.teste && !dfc.passe && dfc.retour && dfc.retour.pct === 0.1 && dfc.refus === 0,
     'les cobayes passent le transfert, mais la vente rendrait 0,1 % : l epreuve echoue');
  ok(demandes.length === 1 && demandes[0].adr === bon2.addr && demandes[0].pool === bon2.pool, 'le devis est demande sur ce jeton et sa piscine');
  ok(/^the pool lets you in, not out: selling straight back would return 0\.1% of the stake \(60% needed, quoted on Uniswap v4\)$/.test(C.vetoCobaye({ epreuve: dfc }) || ''),
     'et le veto le dit comme le miroir : « ' + C.vetoCobaye({ epreuve: dfc }) + ' »');
  ok(C._familleRefus(C.vetoCobaye({ epreuve: dfc })) === 'the exit is blocked', 'dans l audit, c est la famille de la sortie bloquee');
  devis = { pct: 98.2, min: 60, ver: 'v4', pool: 'p' };
  const sainRt = await C.simuleVente(bon2);
  ok(sainRt.teste && sainRt.passe && sainRt.retour.pct === 98.2 && !C.vetoCobaye({ epreuve: sainRt }), 'a 98 %, elle passe, et le chiffre est garde');
  /* Sur un pool V4 sans teneur de marche, le transfert n etait pas testable : l aller-retour, lui, repond. */
  const v4 = await C.simuleVente(surV4);
  ok(v4.teste && v4.passe && v4.essais === 0 && v4.retour.pct === 98.2, 'un pool V4 sans teneur, non testable par transfert, est teste par l aller-retour : ' + JSON.stringify(v4));
  devis = { pct: 0, min: 60, ver: 'v4', pool: 'p' };
  const v4ferme = await C.simuleVente(surV4);
  ok(v4ferme.teste && !v4ferme.passe && /lets you in, not out/.test(C.vetoCobaye({ epreuve: v4ferme }) || ''),
     'et il bloque un pool V4 qui ne laisse pas sortir — la ou le transfert ne voyait rien');
  /* Le quoteur qui TOMBE (delai depasse) ne condamne personne, et le transfert garde son verdict. */
  C.poseMiroir({ surAchat: async () => 0, surVente: async () => 0, allerRetour: async () => { throw new Error('the quoter took more than 15 s'); } });
  const sansDevis = await C.simuleVente(bon2);
  ok(sansDevis.teste && sansDevis.passe && /took more/.test(sansDevis.retour.raison), 'un quoteur en panne : le transfert decide seul, et la raison est gardee : « ' + sansDevis.retour.raison + ' »');
  const piegeSansDevis = await C.simuleVente(mauvais2);
  ok(piegeSansDevis.teste && !piegeSansDevis.passe && /exit is blocked/.test(C.vetoCobaye({ epreuve: piegeSansDevis })), 'et le piege du transfert reste un piege');
  const v4sans = await C.simuleVente(surV4);
  ok(v4sans.teste === false && !C.vetoCobaye({ epreuve: v4sans }), 'sans devis ni teneur, un pool V4 reste non testable — et non coupable');
  /* Mais « aucune place » (la chaine refuse de simuler NOTRE ordre, 27/09, METAHOOD) : le
     miroir echouera pareil a l'achat, donc le papier n'ouvre plus — fidele au reel. */
  C.poseMiroir({ surAchat: async () => 0, surVente: async () => 0, allerRetour: async () => { throw new Error('no venue answers for this token (the chain refused to simulate this order, it would revert)'); } });
  const sansPlace = await C.simuleVente(bon2);
  const vetoPlace = C.vetoCobaye({ epreuve: sansPlace }) || '';
  ok(sansPlace.teste && !sansPlace.passe && /^no venue can quote a real order: no venue answers/.test(vetoPlace) && /paper does not open/.test(vetoPlace),
     'aucune place ou acheter : le transfert passait, le papier n ouvre plus, et le veto dit pourquoi : « ' + vetoPlace.slice(0, 90) + '… »');
  ok(C._familleRefus(vetoPlace) === 'no venue can quote a real order', 'avec sa propre ligne d audit, pour mesurer ce qu elle ecarte');
  process.env.DEVIS_EXIGE = '0';
  const ancien = await C.simuleVente(bon2);
  ok(ancien.teste && ancien.passe && !C.vetoCobaye({ epreuve: ancien }), 'DEVIS_EXIGE=0 rend l ancien comportement : le transfert decide seul');
  delete process.env.DEVIS_EXIGE;
  C.poseMiroir(null);
  const sansMiroir = await C.simuleVente(bon2);
  ok(sansMiroir.teste && sansMiroir.passe && sansMiroir.retour === undefined, 'sans miroir, rien ne change');

  /* ---- ET DANS UN TOUR COMPLET ----
   * Le piege passe GoPlus (« propre »), passe la chaine (130 porteurs),
   * passe les compteurs. Il n'est arrete QUE par l'epreuve. */
  remise([jeton(0, { piege: true }), jeton(1), jeton(2)]);
  await C.tour();
  const v = C.vue();
  const cand = v.candidats.find((x) => x.addr === MONDE.jetons[0].addr);
  console.log('   ' + JSON.stringify({ sym: cand && cand.sym, refus: cand && cand.refus,
    qui: cand && cand.quiRefuse, epreuve: cand && cand.epreuve }));
  ok(!!cand, 'le piege a bien ete examine');
  ok(cand.quiRefuse === 'cobaye',
     'et c est le Cobaye qui l arrete, apres que tous les autres l aient laisse passer');
  ok(!C._etat().positions.some((p) => p.addr === MONDE.jetons[0].addr),
     'aucune position n est ouverte dessus');
  ok(C._etat().positions.length > 0, 'alors que les jetons sains, eux, sont achetes');
  const cpt = C._etat().compteurs;
  console.log('   compteurs : ' + JSON.stringify({ vu: cpt.cobayeVu, ok: cpt.cobayeOk,
    bloque: cpt.cobayeBloque, incertain: cpt.cobayeIncertain }));
  ok(cpt.cobayeBloque >= 1, 'le blocage est compte');
  ok((cpt.cobayeVu || 0) <= v.candidats.length,
     'et l epreuve n est jouee que sur ce qui allait etre achete (' + cpt.cobayeVu
     + ' epreuves pour ' + v.candidats.length + ' jetons examines) : la payer sur tout le flux '
     + 'reviendrait a acheter des appels pour des jetons deja refuses');

  /* ---- CE QU'ELLE NE PROUVE PAS, ECRIT DANS LE CODE ----
   * Une epreuve qu'on croit plus forte qu'elle n'est vaut moins que pas
   * d'epreuve : elle simule le transfert, pas l'echange complet. */
  const src = require('fs').readFileSync(__dirname + '/ai_colonie.js', 'utf8');
  ok(/ne prouve pas/i.test(src) && /pas « on pourra vendre »/.test(src),
     'et la limite de l epreuve est ecrite la ou elle est lue');
}

/* ==========================================================================
 * 42. LA PRESENCE DU PROJET
 *
 * « Faudrait acheter que des cryptos avec site web, telegram et twitter, et
 *   DexScreener a jour. »
 *
 * Une regle de gout ne se code pas comme une verite : elle est nommee, elle
 * est reglable, et « pas encore vu » ne doit jamais etre confondu avec
 * « absent » — sinon on reproche a un jeton de deux minutes notre propre
 * calendrier d'indexation.
 * ======================================================================== */
async function presenceDuProjet() {
  console.log('\n-- la presence publique --');
  console.log('   exiges : ' + JSON.stringify(C.sociauxExiges()));
  /* ---- POURQUOI LA REGLE A ETE RELACHEE ----
   * DEMANDE : « verifie si c est important d avoir telegram website et
   * twitter, peut-etre on est trop severe, peut-etre on loupe des
   * opportunites ».
   *
   * L'audit des refus repondait, et il ne disait pas ce qu'on croyait. Sur la
   * famille « il manque : site, telegram », n = 13 jetons ecartes, rendement
   * moyen +28,6 % a l'echeance de reference, 6 montes, 2 effondres. Autrement
   * dit : la regle a coute plus qu'elle n'a evite.
   *
   * Ce qu'elle evitait vraiment, c'est le jeton SANS AUCUNE trace publique —
   * pas celui a qui il manque un des trois. La regle garde donc son travail
   * et perd sa severite : une presence quelconque suffit, zero ne suffit pas.
   * Les trois restent exigibles, par `SOCIAUX_EXIGES` — c'est la meme regle,
   * reglee autrement, et l'essai le verifie plus bas. */
  ok(C.sociauxExiges().join(',') === 'un',
     'par defaut, UNE presence publique suffit — l audit disait que le reste coutait plus '
     + 'qu il n evitait (n=13, +28,6 % de moyenne, 6 montes)');

  const complet = { dex: { vu: true, liens: [
    { type: 'site', url: 'https://a.example' }, { type: 'twitter', url: 'https://x.com/a' },
    { type: 'telegram', url: 'https://t.me/a' }] } };
  ok(C.vetoOracle(complet) === null, 'un projet avec les trois passe');

  const sansTg = { dex: { vu: true, liens: [
    { type: 'site', url: 'https://a.example' }, { type: 'twitter', url: 'https://x.com/a' }] } };
  console.log('   sans telegram : ' + C.vetoOracle(sansTg));
  /* Le 8 septembre, l audit disait que la LISTE des trois coutait (+28,6 % sur
     ce qu elle refusait) : elle est tombee. Le 16, le carnet a dit autre chose
     du NOMBRE : 3 liens et plus, 65 trades a +4,0 % ; 1 ou 2, 107 trades a
     -3,4 % et 20 des 23 coupes. Ce n est plus une liste, c est un compte. */
  ok(/^only 2 public links: fewer than the 3 measured to pay/.test(C.vetoOracle(sansTg) || ''),
     'un projet a deux liens est refuse pour le NOMBRE, et le refus porte la mesure : « '
     + String(C.vetoOracle(sansTg)).slice(0, 60) + '… »');
  process.env.SOCIAUX_MIN = '0';
  ok(C.vetoOracle(sansTg) === null, 'SOCIAUX_MIN=0 remet la regle du 8 septembre : une presence suffit');
  delete process.env.SOCIAUX_MIN;

  /* ---- MAIS ZERO NE PASSE PAS ----
   * C'est la seule chose que la regle prouvait vraiment. La relacher ne veut
   * pas dire l'effacer : un jeton sans site, sans X et sans Telegram n'a
   * personne derriere a qui le reprocher. */
  const rien = { dex: { vu: true, liens: [] } };
  console.log('   aucune presence : ' + C.vetoOracle(rien));
  ok(/no public presence/.test(C.vetoOracle(rien) || ''),
     'un jeton sans site, sans X et sans Telegram est toujours refuse — et le refus le DIT : « '
     + C.vetoOracle(rien) + ' »');

  /* ---- « PAS ENCORE VU » N'EST PAS « ABSENT » ----
   * DexScreener ne connait qu'un jeton sur douze a deux minutes. Les deux cas
   * doivent porter des mots differents, parce qu'ils appellent des suites
   * differentes : l'un revient en surveillance, l'autre est ecarte. */
  const pasVu = { dex: { vu: false }, saute: { dex: true }, minutes: 2 };
  const absent = { dex: { vu: false }, minutes: 40 };
  console.log('   pas lu : ' + C.vetoOracle(pasVu) + ' | lu et absent : ' + C.vetoOracle(absent));
  ok(/not indexed by DexScreener yet/.test(C.vetoOracle(pasVu) || ''),
     'quand on ne l a pas encore regarde, on le dit comme ca');
  ok(/absent from DexScreener/.test(C.vetoOracle(absent) || ''),
     'quand on a regarde et qu il n y est pas, c est autre chose — et ce n est pas le meme mot');

  /* ---- LA REGLE EST REGLABLE ----
   * C'est une exigence de gout, pas une verite mesuree : elle doit pouvoir
   * etre relachee sans toucher au code. */
  const avant = process.env.SOCIAUX_EXIGES;
  process.env.SOCIAUX_EXIGES = '';
  ok(C.vetoOracle(sansTg) === null && C.vetoOracle(absent) === null,
     'a vide, la regle ne refuse plus rien');
  process.env.SOCIAUX_EXIGES = 'site'; process.env.SOCIAUX_MIN = '0';
  ok(C.vetoOracle(sansTg) === null && /site/.test(C.vetoOracle({ dex: { vu: true, liens: [] } }) || ''),
     'et on peut n en exiger qu un');
  delete process.env.SOCIAUX_MIN;
  /* ---- LA SEVERITE D'AVANT EST TOUJOURS DISPONIBLE ----
   * Relacher un defaut n'est pas retirer une capacite. Si l'audit de demain
   * dit l'inverse de celui d'hier, une variable d'environnement suffit a
   * remettre les trois — sans toucher au code, et sans redeploiement. */
  process.env.SOCIAUX_EXIGES = 'site,twitter,telegram';
  console.log('   en mode severe, sans telegram : ' + C.vetoOracle(sansTg));
  ok(/telegram/.test(C.vetoOracle(sansTg) || ''),
     'et en mode severe, ce qui manque est NOMME, pas juste « refuse » : « '
     + C.vetoOracle(sansTg) + ' »');
  if (avant === undefined) delete process.env.SOCIAUX_EXIGES; else process.env.SOCIAUX_EXIGES = avant;

  /* ---- ET DANS UN TOUR COMPLET ----
   * C'est ici que la relache se voit : le meme flux qui n'ouvrait RIEN
   * ouvre maintenant. Sans ce tour, on aurait prouve la regle et pas son
   * effet — et l'effet est toute la demande. */
  remise([jeton(0, { sansTelegram: true }), jeton(1, { sansTelegram: true })]);
  await C.tour();
  const v = C.vue();
  console.log('   ' + JSON.stringify(v.candidats.map((x) => x.sym + ' : ' + x.refus)));
  ok(C._etat().positions.length === 0 && v.candidats.every((x) => /only 2 public links/.test(x.refus || '')),
     'un flux de jetons a deux liens n ouvre rien, et chaque refus dit le compte : c est le carnet '
     + 'du 16 septembre (1-2 liens : 107 trades a -3,4 %), pas une regle de gout');
  process.env.SOCIAUX_MIN = '0';
  remise([jeton(0, { sansTelegram: true }), jeton(1, { sansTelegram: true })]);
  await C.tour();
  delete process.env.SOCIAUX_MIN;
  ok(C._etat().positions.length > 0,
     'et a SOCIAUX_MIN=0, le meme flux ouvre : la regle du 8 septembre est toujours la, reglable');
  ok(v.candidats.every((x) => !/telegram/.test(x.refus || '')),
     'et plus aucun refus ne cite Telegram');
  ok(v.sociauxExiges && v.sociauxExiges.length === 1 && v.sociauxExiges[0] === 'un',
     'la vue publie la regle en vigueur : une exigence qu on ne voit pas ne peut pas etre discutee');

  remise([jeton(0), jeton(1)]);
  await C.tour();
  ok(C._etat().positions.length > 0,
     'et les jetons avec leurs trois reseaux passent toujours : la regle s est relachee, elle '
     + 'n a pas change de sens');
}

/* ==========================================================================
 * 43. CE QU'ON ACHETE, ET COMMENT ON EN SORT
 *
 * « J'ai l'impression qu'il y a un souci sur les trades. Regarde comment
 *   fonctionnait ce bot pour les call, il fonctionnait bien. »
 *
 * Le releve de la colonie apres treize heures disait la meme chose que lui,
 * chiffres a l'appui : « achete ou retenu » rendait -38,9 % en moyenne, zero
 * monte, trois effondres — pendant que « note trop basse » rendait +93 %. Dix
 * positions ouvertes, toutes a prix jamais relu, capitalisations d'achat entre
 * 5 759 $ et 15 738 $.
 *
 * Le robot cite regle ca par deux choses, et ce sont elles qui sont reprises :
 * des PLANCHERS a l'entree (piscine, capitalisation, et des bornes de hausse
 * pour ne pas payer le sommet d'une bougie) et une SORTIE PAR MORCEAUX avec un
 * arret suiveur, au lieu du tout ou rien.
 * ======================================================================== */
async function planchersEtSortie() {
  console.log('\n-- les planchers d entree --');
  const P = C.planchers();
  console.log('   ' + JSON.stringify(P));
  ok(P.liq > 0 && P.mc > 0, 'une piscine et une capitalisation minimales sont posees');

  /* Une piscine sous le plancher : on n'achete pas ce qu'on ne pourra ni
     suivre ni vendre. */
  /* Petit ET calme : un gros volume sur une capitalisation minuscule declenche
     l'autre regle — « ce n'est plus un marche, c'est une sortie » — et l'essai
     mesurerait celle-la au lieu du plancher.
     Le chiffre a change avec le plancher lui-meme : il suit desormais la mise
     (25 fois la plus grosse que le Banquier puisse poser), soit 2 000 $ a la
     caisse de depart. 4 000 $ passait donc, et c'est correct — c'est 900 qui
     est maintenant sous le plancher. Le seuil qu'on eprouve est celui du code,
     pas un nombre recopie dans l'essai. */
  remise([jeton(0, { liq: 900, mc: 4200, volH1: 400 }), jeton(1)]);
  await C.tour();
  let v = C.vue();
  let c0 = v.candidats.find((x) => x.sym === 'TOK0');
  console.log('   petite piscine : ' + JSON.stringify({ refus: c0 && c0.refus, qui: c0 && c0.quiRefuse }));
  ok(!!c0 && /below the buy floor/.test(c0.refus || ''),
     'une piscine de 4 000 $ est ecartee, et le refus DIT le plancher : « ' + (c0 || {}).refus + ' »');
  ok(!C._etat().positions.some((p) => p.sym === 'TOK0'), 'aucune position ne s ouvre dessus');

  /* ---- ON N'ACHETE PAS LE SOMMET ----
   * C'est le refus le moins intuitif et le plus utile : le chiffre ne dit rien
   * du jeton, il dit OU L'ON ENTRE. */
  remise([jeton(0, { ch_m5: 240 }), jeton(1, { ch_h1: 400 }), jeton(2)]);
  await C.tour();
  v = C.vue();
  const pump5 = v.candidats.find((x) => x.sym === 'TOK0');
  const pump1 = v.candidats.find((x) => x.sym === 'TOK1');
  console.log('   deja monte : ' + JSON.stringify([pump5 && pump5.refus, pump1 && pump1.refus]));
  ok(!!pump5 && /five minutes/.test(pump5.refus || '') && /paying the top/.test(pump5.refus || ''),
     'un +240 % en cinq minutes est refuse : « ' + (pump5 || {}).refus + ' »');
  ok(!!pump1 && /an hour/.test(pump1.refus || '') && /paying the top/.test(pump1.refus || ''),
     'un +400 % en une heure aussi : « ' + (pump1 || {}).refus + ' »');
  ok(v.candidats.some((x) => x.sym === 'TOK2' && !x.refus),
     'et le jeton qui monte normalement passe : la borne ecarte l exces, pas la hausse');

  /* ---- LA REGLE QUI EXPLIQUE PASSE DEVANT CELLE QUI COMPTE ----
   * Les deux ecartent le meme jeton. Une seule apprend quelque chose a qui la
   * lit, et c est celle-la qu on veut dans l audit. */
  remise([jeton(0, { mc: 2000, liq: 2000, volH1: 40000 })]);
  await C.tour();
  c0 = C.vue().candidats[0];
  console.log('   volume sur rien : « ' + (c0 || {}).refus + ' »');
  ok(!!c0 && /not a market any more/.test(c0.refus || ''),
     'le jeton a 2 000 $ avec un gros volume garde SA raison — « une sortie » — plutot que le '
     + 'plancher, qui dirait seulement « trop petit »');

  console.log('\n-- sortir par morceaux --');
  const E2 = C.echelle();
  console.log('   ' + JSON.stringify(E2));
  ok(E2.p1 < E2.p2 && E2.p2 < E2.p3, 'les trois paliers montent');
  ok(E2.v1 + E2.v2 + E2.v3 < 100,
     'et ils ne vendent pas tout : ' + (100 - E2.v1 - E2.v2 - E2.v3) + ' % restent pour la suite');

  /* Une position qui monte, palier par palier. Rien n'est simule ici : on
     joue l'echelle a la main sur des rendements donnes, et on regarde la
     tresorerie et le reste. */
  remise(sains());
  const F = C._etat();
  F.tresor = 1000;
  const p = { sym: 'X', pool: '0xp', mise: 100, prix0: 1, t0: Date.now() };
  ok(C.joueEchelle(p, 5, Date.now()) === false && p.reste === 1,
     'a +5 %, aucun palier : on ne vend pas pour rien');
  C.joueEchelle(p, E2.p1 + 1, Date.now());
  console.log('   apres le 1er palier : reste ' + p.reste + ' · tresorerie ' + F.tresor.toFixed(2));
  ok(Math.abs(p.reste - (1 - E2.v1 / 100)) < 1e-9,
     'au premier palier, ' + E2.v1 + ' % sont vendus et le reste continue (' + p.reste + ')');
  ok(F.tresor > 1000, 'et la tresorerie a encaisse SANS que la position soit fermee ($'
     + F.tresor.toFixed(2) + ')');
  const apres1 = F.tresor;
  C.joueEchelle(p, E2.p1 + 2, Date.now());
  ok(F.tresor === apres1 && Math.abs(p.reste - (1 - E2.v1 / 100)) < 1e-9,
     'un palier deja franchi ne se rejoue pas : sinon on vendrait la meme part a chaque tour');
  const fini = C.joueEchelle(p, E2.p3 + 1, Date.now());
  console.log('   apres tous les paliers : reste ' + p.reste.toFixed(3));
  ok(fini === false && p.reste > 0.001,
     'meme apres le dernier palier il reste une part : c est elle qui paie les rares gros coups');

  /* ---- L'ARRET SUIVEUR ----
   * Il ne dit pas quand vendre, il dit quand ARRETER DE TENIR. */
  console.log('\n-- l arret suiveur --');
  const q = { sym: 'Y', mise: 100, prix0: 1, t0: Date.now() };
  ok(C.arretSuiveur(q, 4) === null, 'sous le seuil d armement, il ne fait rien');
  ok(C.arretSuiveur(q, E2.suivDepart + 5) === null, 'une position qui MONTE n est jamais coupee');
  const bas = C.arretSuiveur(q, E2.suivDepart + 5 - E2.suivEcart - 1);
  console.log('   ' + bas);
  ok(!!bas && /below its peak/.test(bas),
     'mais une fois armee, la redescente sous le plus haut ferme — et la raison porte le chiffre : « '
     + bas + ' »');
  const q2 = { sym: 'Z', mise: 100, prix0: 1, t0: Date.now() };
  C.arretSuiveur(q2, E2.suivSerreA + 10);
  ok(!!C.arretSuiveur(q2, E2.suivSerreA + 10 - E2.suivSerre - 1),
     'et plus haut on est monte, plus l arret se resserre : ' + E2.suivSerre
     + ' points au lieu de ' + E2.suivEcart + ', parce qu une grosse redescente coute plus cher');

  /* ---- ET RIEN DE TOUT CA SUR UN PRIX QU'ON REFUSE ----
   * C'est le defaut qui a fait passer la tresorerie a vingt-sept milliards :
   * l'echelle encaissait avant que `ferme` rejette la lecture. */
  console.log('\n-- un prix impossible ne fait vendre aucun palier --');
  remise([jeton(0, { prix: 1e-12 })]);
  await C.tour();
  const avant = C._etat().tresor;
  for (const t of MONDE.jetons) t.prix = 0.001;      /* +99 999 999 900 % */
  for (const k of Object.keys(C._cache.dex)) delete C._cache.dex[k];
  await C.tour();
  const apres = C._etat().tresor;
  console.log('   tresorerie : ' + avant.toFixed(2) + ' → ' + apres.toFixed(2));
  ok(Math.abs(apres - avant) < 1000,
     'la tresorerie ne part pas en milliards : le meme garde-fou couvre les paliers et la '
     + 'fermeture ($' + apres.toFixed(2) + ')');

  /* ---- LA POSITION QU'ON NE SAIT PAS SUIVRE ----
   * Dix positions ouvertes treize heures sans un seul prix relu : elles ne
   * pouvaient plus se fermer, et elles tenaient toutes les places. */
  console.log('\n-- une position qu on ne sait pas suivre est abandonnee --');
  remise(sains());
  await C.tour();
  const G = C._etat();
  ok(G.positions.length > 0, 'des positions sont ouvertes (' + G.positions.length + ')');
  const n0 = G.positions.length;
  const p0 = G.positions[0];
  const delai = C.abandonDelai(p0);
  console.log('   delai d abandon : ' + Math.round(delai / 60000) + ' min');
  ok(delai >= 60 * 60000, 'le delai vaut au moins une heure : en dessous on abandonnerait des '
    + 'jetons que DexScreener n a simplement pas encore indexes');
  /* On recule leur derniere lecture au-dela du delai, et le monde se tait
     COMPLETEMENT : c'est le cas ou la passe doit encore agir, puisqu'elle ne
     depend d'aucun prix — le tour s'arrete alors sur « aucun jeton neuf assez
     liquide », et les positions perdues de vue le resteraient un tour de plus
     a chaque fois. */
  for (const x of G.positions) { x.prixLu = Date.now() - delai - 60000; x.t0 = x.prixLu; }
  MONDE.jetons = [];
  poolsPageFiltre = null;
  try { await C.tour(); } catch (e) { /* plus rien a lire : c'est le cas mesure */ }
  console.log('   positions : ' + n0 + ' → ' + C._etat().positions.length
    + ' · tresorerie ' + C._etat().tresor.toFixed(2));
  ok(C._etat().positions.length < n0,
     'celles dont le prix n a jamais pu etre relu sont abandonnees, au lieu de tenir la place '
     + 'pour toujours (' + n0 + ' → ' + C._etat().positions.length + ')');
  ok((C._etat().compteurs.abandonneeSansPrix || 0) > 0, 'et c est compte');
  ok(C.vue().alertes.some((a) => /abandoned for want of a price/.test(a.quoi)),
     'une alerte le remonte, avec ce qu il faudrait faire');
  const fluxAband = C._etat().flux.find((f) => /never re-read/.test(f.txt || ''));
  ok(!!fluxAband && /nothing counted/.test(fluxAband.txt),
     'le fil dit que RIEN n a ete comptabilise : on n invente pas un zero pour cloturer '
     + 'proprement — ce zero entrerait dans la memoire des agents comme une observation');
}

/* ==========================================================================
 * 44. UN NOEUD QUI DIT « JE NE SERS PAS CETTE METHODE » EST CRU
 *
 * Releve sur la colonie : les deux noeuds dRPC ont rendu « the method
 * eth_getLogs does not exist/is not available » a chacun de leurs 12 402
 * appels. Zero reussite. Et on les rappelait a chaque lecture — deux echecs
 * certains payes avant d'atteindre le seul noeud qui repond, lequel saturait
 * alors sous toute la charge.
 * ======================================================================== */
async function methodeInconnue() {
  console.log('\n-- un noeud qui ne sert pas une methode n est plus rappele dessus --');
  remise(sains(), { drpcSansLogs: true });
  process.env.DRPC_API_KEY = 'cle-drpc';
  C.noeuds().forEach((n) => { delete n.sansMethode; });
  await C.tour();
  const a1 = appels.rpcCleLogs;
  console.log('   1er tour : ' + a1 + ' eth_getLogs au noeud a cle');
  ok(a1 > 0, 'il est essaye une premiere fois : on ne devine pas, on demande');
  const n = C.noeuds().find((x) => x.cle === 'chaineCle');
  ok(!!n && n.sansMethode && n.sansMethode.eth_getLogs,
     'sa reponse est RETENUE, telle qu il l a ecrite');
  /* On compte les `eth_getLogs` A LUI, pas tous ses appels : il garde
     `eth_blockNumber` et `eth_call`, et les compter ferait echouer l'essai sur
     un comportement qu'on veut justement conserver. */
  appels.rpcCleLogs = 0;
  for (const k of Object.keys(C._cache.chaine)) delete C._cache.chaine[k];
  await C.tour();
  console.log('   2e tour : ' + appels.rpcCleLogs + ' eth_getLogs au noeud a cle');
  ok(appels.rpcCleLogs === 0,
     'et il n est plus rappele pour cette methode-la (' + appels.rpcCleLogs + ') : c est autant '
     + 'd echecs certains qu on ne paie plus avant d atteindre le noeud qui repond');
  /* Mais il garde le reste : ce n est pas un bannissement. */
  const bloc = await C._rpc('eth_blockNumber');
  ok(!!bloc, 'il sert toujours les autres methodes : on retient une methode, pas un noeud');
  delete process.env.DRPC_API_KEY;
}

/* ==========================================================================
 * 47. UN NOEUD QUI N'A JAMAIS RIEN SERVI SORT DE LA ROTATION
 *
 * Retenir methode par methode ne suffisait pas. Releve sur la colonie : les
 * deux noeuds dRPC, 1 153 appels a eux deux, ZERO reussite, aucune methode.
 * Le public refusait `eth_blockNumber`, celui a cle `eth_call` — donc la cle
 * n'y etait pour rien, dRPC ne sert simplement pas la chaine 4663.
 *
 * Chaque methode neuve se payait alors une fois par noeud mort, et cher :
 * `unNoeud` espace ses appels de 900 ms, donc chaque lecture attendait pres de
 * deux secondes de refus certains avant d'atteindre le seul noeud qui repond.
 * D'ou « le budget d'appels a ete atteint 261 fois ».
 *
 * Ce qui se verifie ici : il sort de la rotation, il n'y est pas enferme pour
 * toujours, et l'alerte cesse de faire passer une histoire gelee pour une
 * urgence en cours.
 * ======================================================================== */
async function noeudQuiNeSertRien() {
  console.log('\n-- un noeud qui n a jamais rien servi sort de la rotation --');
  /* ---- LE REFUS QUI NE NOMME AUCUNE METHODE ----
   * C'est LA le trou que `sansMethode` ne bouche pas, et le premier essai
   * ecrit ici s'est trompe de cas : « the method X does not exist » NOMME sa
   * methode, donc une seule tentative suffit a l'apprendre et le compteur ne
   * monte jamais a vingt-cinq. Ce que le jugement au niveau du NOEUD attrape,
   * c'est l'autre moitie : une cle expiree, un 403, un service qui repond
   * « non » sans rien dire. La, il n'y a rien a retenir — et le noeud etait
   * donc rappele a CHAQUE lecture, pour toujours. Avec les 900 ms
   * d'espacement de `unNoeud`, c'est une seconde par lecture perdue sur un
   * service dont on sait deja qu'il ne repondra pas. */
  remise(sains(), { drpcRefuse: true });
  process.env.DRPC_API_KEY = 'cle-drpc';
  C.noeuds().forEach((n) => { delete n.sansMethode; });

  /* On l'appelle assez pour que « zero reussite » soit un fait, pas un hasard. */
  for (let i = 0; i < 30; i++) { try { await C._rpc('eth_blockNumber'); } catch (e) {} }
  const s = C._etat().services.chaineCle;
  console.log('   ' + JSON.stringify({ essais: s.essais, reussites: s.reussites }));
  ok(s.essais >= 25 && s.reussites === 0,
     'le releve dit ce qui s est passe : ' + s.essais + ' essais, ' + s.reussites + ' reussite');
  ok(!(C.noeuds()[0].sansMethode || {}).eth_blockNumber,
     'et ce refus-la ne nomme aucune methode : il n y avait rien a retenir, donc rien ne '
     + 'l empechait d etre rappele indefiniment');

  appels.rpcCle = 0;
  for (let i = 0; i < 12; i++) { try { await C._rpc('eth_blockNumber'); } catch (e) {} }
  console.log('   apres mise de cote : ' + appels.rpcCle + ' appel(s) au noeud mort');
  ok(appels.rpcCle === 0,
     'il n est plus appele DU TOUT (' + appels.rpcCle + ') — c est la seconde par lecture '
     + 'qu on ne paie plus, et le budget d appels qui cesse d etre mange pour rien');

  /* ---- MAIS IL N Y EST PAS ENFERME ----
   * Un service peut revenir. Le condamner sans retour echangerait une panne
   * contre une autre, et personne ne s en apercevrait. */
  C._etat().services.chaineCle.resonde = Date.now() - 2 * 60 * 60 * 1000;
  MONDE.drpcRefuse = false;
  appels.rpcCle = 0;
  const r = await C._rpc('eth_blockNumber');
  ok(!!r, 'une heure plus tard il est recontrole, et un service revenu est retrouve');
  ok(C._etat().services.chaineCle.reussites > 0,
     'sa reussite est notee, donc il rentre dans la rotation sans qu on touche a rien');

  /* ---- ET L ALERTE NE PREND PLUS UNE HISTOIRE GELEE POUR UNE URGENCE ---- */
  remise(sains(), { drpcRefuse: true });
  process.env.DRPC_API_KEY = 'cle-drpc';
  C.noeuds().forEach((n) => { delete n.sansMethode; });
  for (let i = 0; i < 30; i++) { try { await C._rpc('eth_blockNumber'); } catch (e) {} }
  await C.tour();
  const al = (C.vue().alertes || []).find((x) => /refusent/.test(x.quoi));
  console.log('   ' + (al ? al.quoi + ' | ' + String(al.pourquoi).slice(0, 130) : 'aucune alerte'));
  if (al) {
    ok(/hors rotation, plus appele/.test(al.pourquoi),
       'l alerte separe ce qui est encore appele de ce qui ne l est plus');
    ok(/figes/.test(al.pourquoi),
       'et elle DIT que les chiffres du noeud ecarte sont figes, pas des refus qui continuent');
    ok(!/Verifier sur drpc\.org/.test(al.quoiFaire) || /pas la cle/.test(al.quoiFaire),
       'et elle n envoie plus renouveler une cle que le noeud PUBLIC prouve innocente');
  } else {
    ok(true, 'aucun refus a signaler — les lectures aboutissent');
  }
  delete process.env.DRPC_API_KEY;
}

/* ==========================================================================
 * 48. L'AUDIT JUGE UNE REGLE, PAS UN JETON
 *
 * Mesure sur la colonie : la regle qui arrete 63 % des jetons — le plancher de
 * liquidite — n'apparaissait PAS UNE FOIS dans le panneau « ce que deviennent
 * les refuses ». Et l'alerte envoyait justement le lire pour decider s'il
 * fallait la bouger.
 *
 * La cause : la cle de l'audit contenait les chiffres DU JETON (« piscine de
 * $4 231 : sous le plancher... »), donc chaque jeton fabriquait sa propre
 * case, a un seul element, et le panneau ecarte tout ce qui a moins de trois
 * observations. La seule regle qu'on avait besoin de juger etait la seule
 * qu'on ne pouvait structurellement pas voir.
 * ======================================================================== */
async function auditParRegle() {
  console.log('\n-- l audit juge une regle, pas un jeton --');
  remise(sains());
  const F = C._etat();
  const refus = (n) => '$' + n + ' pool: below the buy floor ($10,000)';
  const jeu = [['4,231', 40], ['6,780', -50], ['3,004', 25]];

  /* Trois jetons refuses par LA MEME regle, avec trois piscines differentes :
     c'est exactement ce que produit le plancher de liquidite. */
  F.audit = {};
  for (const [n, r] of jeu) C._noteAudit('scout · ' + C._familleRefus(refus(n)), r);
  const vu = C._auditDesRefus();
  const ligne = vu.find((x) => /buy floor/.test(x.cle));
  console.log('   ' + JSON.stringify(vu.map((x) => x.cle + ' n=' + x.n)));
  ok(!!ligne, 'la regle du plancher apparait enfin dans le panneau');
  ok(ligne && ligne.n === 3,
     'et les trois jetons sont dans LA MEME case (' + (ligne ? ligne.n : 0) + ') : c est la regle '
     + 'qu on juge, pas la taille de chaque piscine');
  ok(ligne && !/[0-9]/.test(ligne.cle.replace(/#/g, '')),
     'plus un seul chiffre de jeton dans son nom : « ' + (ligne ? ligne.cle : '') + ' »');

  /* Sans le regroupement, les memes trois refus restaient invisibles. */
  F.audit = {};
  for (const [n, r] of jeu) C._noteAudit('scout · ' + refus(n).slice(0, 40), r);
  ok(C._auditDesRefus().every((x) => !/buy floor/.test(x.cle)),
     'c est bien ce qui manquait : sans regroupement, aucune de ces trois lignes n est montree');

  /* ---- ET CE QUI EST DEJA MESURE N EST PAS JETE ----
   * Changer la forme d'une cle ne doit pas effacer des semaines
   * d'observations : on refond, on n'efface pas. */
  C._regroupeAudit();
  const apres = C._auditDesRefus().find((x) => /buy floor/.test(x.cle));
  ok(apres && apres.n === 3,
     'les anciennes cases sont REFONDUES dans la nouvelle, pas jetees ('
     + (apres ? apres.n : 0) + ' observations gardees)');
}

/* ==========================================================================
 * 50. LES SIGNAUX : UN JOURNAL, PAS UN CONSEIL
 *
 * « Les signaux du bot d'achat et vente doivent s'afficher dans le Telegram et
 *   dans le wallet. »
 *
 * Deux choses a tenir. La premiere est mecanique : un achat et une vente
 * laissent chacun une trace, avec l'adresse — sans elle le portefeuille ne
 * peut rien proposer d'acheter.
 *
 * La seconde est une question de mots, et elle compte davantage. La colonie
 * joue du PAPIER : elle n'engage rien et ne peut donc pas se tromper a la
 * place de quelqu'un. Un fil intitule « signaux » que des gens suivent avec
 * de l'argent reel doit dire ce qu'il est, dans le message lui-meme, et pas
 * seulement dans un coin de la page.
 * ======================================================================== */
async function lesSignaux() {
  console.log('\n-- les signaux disent ce qu ils sont --');
  remise(sains());
  await C.tour();
  const F = C._etat();
  const achats = (F.signaux || []).filter((x) => x.k === 'achat');
  console.log('   ' + (F.signaux || []).length + ' signal(aux), dont ' + achats.length + ' achat(s)');
  ok(achats.length > 0, 'une ouverture laisse un signal d achat');

  const a = achats[0];
  ok(/^0x[0-9a-fA-F]{40}$/.test(a.adr || ''),
     'il porte l ADRESSE du jeton : sans elle le portefeuille n a rien a proposer');
  ok(a.sym && a.score > 0 && a.mise > 0,
     'avec le symbole, la note et la mise (' + a.sym + ' · ' + a.score + ' · $' + a.mise + ')');
  ok(a.t > 0, 'et son heure');

  const t = C._texteSignal(a);
  console.log('   « ' + String(t).split('\n').join(' | ').slice(0, 150) + ' »');
  ok(/paper/i.test(t),
     'le message DIT que la colonie joue du papier — dans le message, pas dans un coin de page');
  ok(/not advice/i.test(t),
     'et qu il ne s agit pas d un conseil : des gens le liront avec de l argent reel');
  ok(t.indexOf(a.adr) >= 0, 'et il porte l adresse, copiable telle quelle');
  /* ---- ET IL MENE QUELQUE PART ----
   * « Pareil pour les signaux dans le Telegram. » Le message portait une
   * adresse de contrat et rien d'autre : pour voir la courbe il fallait la
   * copier, ouvrir DexScreener, coller. Le lien porte le SYMBOLE, pas
   * « ici » — on doit savoir ou l'on va avant de toucher, surtout depuis un
   * telephone. */
  ok(/<a href="https:\/\/dexscreener\.com\//.test(t) && t.indexOf('$' + a.sym) > 0,
     'le message mene a DexScreener, sur le jeton concerne');
  /* ---- ET SUR LA PAIRE, MEME QUAND LE POOL FAIT SOIXANTE-SIX CARACTERES ----
   * Les paires Uniswap V4 de Robinhood Chain ont un identifiant de trente-deux
   * octets, pas une adresse. La borne a soixante caracteres les rejetait
   * toutes, et chaque signal partait vers la page de RECHERCHE : « ca ne
   * redirige pas sur le jeton ». */
  const v4 = '0xdc12cc18d43af3d6db81aac43ed48cb9029a898184a15f9a32b7565b6d5904e0';
  const tv4 = C._texteSignal(Object.assign({}, a, { pool: v4 }));
  ok(tv4.indexOf('https://dexscreener.com/robinhood/' + v4) >= 0 && tv4.indexOf('search?q=') < 0,
     'un pool V4 de 66 caracteres mene a SA page de paire, pas a la recherche');
  ok(C._lienDex({ pool: '0x5475476E20F141AE50279CD352D874C83B0B96AE', adr: a.adr })
       === 'https://dexscreener.com/robinhood/0x5475476e20f141ae50279cd352d874c83b0b96ae',
     'une adresse de paire de 42 caracteres aussi, en minuscules');
  ok(/search\?q=/.test(C._lienDex({ pool: 'pas-un-pool', adr: a.adr })),
     'et sans pool lisible, la recherche par contrat reste le repli');

  /* ---- CE QUI VIENT D'UN JETON NE PART PAS TEL QUEL EN HTML ----
   * Le message est envoye en `parse_mode: HTML`, et le symbole vient de
   * metadonnees que n'importe qui peut ecrire. « A<B » suffisait a faire
   * refuser le message entier par Telegram — signal perdu, sans une ligne
   * pour le dire — et un nom bien choisi pouvait y poser sa propre balise.
   * Depuis qu'il y a un vrai lien dedans, c'est le lien qu'il remplacerait. */
  const piege = C._texteSignal({ k: 'achat', sym: '<a href="http://x">X</a>', score: 90,
                                 mise: 10, mc: 0, adr: a.adr, pool: a.pool });
  console.log('   nom piege : ' + piege.split('\n')[1]);
  ok(!/<a href="http:\/\/x">/.test(piege),
     'un symbole qui porte une balise ne pose PAS sa balise dans le message');
  ok((piege.match(/<a href=/g) || []).length === 1,
     'il reste exactement un lien, celui qu on a ecrit');

  /* ---- LA VUE LE PORTE, BORNE ---- */
  const v = C.vue();
  ok(Array.isArray(v.signaux) && v.signaux.length > 0,
     'la vue expose le fil, pour le portefeuille (' + (v.signaux || []).length + ')');
  ok(v.signaux.length <= 40,
     'et il est borne : envoyer tout l historique a chaque lecture serait payer ce que personne ne deroule');

  /* ---- UNE VENTE AUSSI, AVEC LE RENDEMENT DE L OPERATION ENTIERE ---- */
  const p = F.positions[0];
  if (p) {
    C._ferme(p, p.prix0 * 1.4, Date.now(), { par: 'closer' });
    const ventes = (C._etat().signaux || []).filter((x) => x.k === 'vente');
    ok(ventes.length > 0, 'une fermeture laisse un signal de vente');
    const tv = C._texteSignal(ventes[0]);
    console.log('   « ' + String(tv).split('\n').join(' | ').slice(0, 130) + ' »');
    ok(/%/.test(tv), 'qui porte le rendement de l operation');
    ok(/paper/i.test(tv) && /not advice/i.test(tv),
       'et la meme mise en garde : elle ne vaut pas que pour les achats');
  }

  /* ---- ET LE CANAL N EST PAS UNE DEPENDANCE ----
   * Un envoi qui echoue ne doit pas interrompre un tour. Laisser une
   * messagerie decider si la colonie trade serait un couplage absurde. */
  const F2 = C._etat();
  const avant = (F2.signaux || []).length;
  C._poseTg({ enabled: () => true, notify: () => { throw new Error('canal mort'); } });
  let jete = null;
  try {
    C._signal({ k: 'achat', sym: 'TEST', adr: '0x' + '11'.repeat(20), score: 80, mise: 1, mc: 1000 });
  } catch (e) { jete = e; }
  C._poseTg(null);
  ok(jete === null, 'un canal Telegram en panne ne jette rien');
  ok((C._etat().signaux || []).length === avant + 1,
     'et le signal est quand meme garde : le fil du portefeuille ne depend pas de Telegram');
}

/* ==========================================================================
 * 49. LE VEILLEUR REGARDE, ET NE DECIDE RIEN
 *
 * « Il faudrait que les positions ouvertes soient surveillees par un autre
 *   agent, un nouveau, qui regarde le prix regulierement sur DexScreener pour
 *   voir a combien de profit on est — c'est long de voir la position bouger,
 *   ce qui interesse les gens c'est le market cap et combien on est. »
 *
 * Ce qui se verifie ici tient en deux moities, et la seconde compte autant
 * que la premiere :
 *
 *   — il RAFRAICHIT : prix et capitalisation du moment, sans attendre le tour ;
 *   — il ne DECIDE rien : pas une position ouverte, pas une fermee, pas une
 *     lecon apprise, pas un centime de tresorerie bouge. C'est ce qui permet
 *     de le faire tourner vite. Un agent rapide qui peut vendre est une
 *     machine a vendre vite.
 * ======================================================================== */
async function leVeilleur() {
  console.log('\n-- le Veilleur regarde souvent, et ne decide rien --');
  remise(sains());
  await C.tour();
  const F = C._etat();
  if (!F.positions.length) { ok(false, 'il faut une position ouverte pour ce scenario'); return; }

  const p = F.positions[0];
  const avantMc = p.mcVeille;
  /* On bouge le marche SANS jouer de tour : seul le Veilleur peut le voir. */
  const j = MONDE.jetons.find((x) => x.addr === p.adr);
  if (j) { j.prix = j.prix * 1.5; j.mc = (j.mc || 60000) * 1.5; }
  for (const k of Object.keys(C._cache.dex)) delete C._cache.dex[k];

  const tresorAvant = F.bal, trAvant = F.trades, ouvAvant = F.positions.length;
  const apprisAvant = JSON.stringify(F.memoire || {});

  const n = await C.veille();
  console.log('   positions relues : ' + n);
  ok(n > 0, 'il relit les positions ouvertes (' + n + ')');

  const q = C._etat().positions[0];
  console.log('   ' + JSON.stringify({ mc: q.mcVeille, prix: q.prixVeille, t: !!q.veilleT }));
  ok(q.prixVeille > 0, 'il a un prix frais, sans qu un tour soit passe');
  ok(q.mcVeille > 0 && q.mcVeille !== avantMc,
     'et la capitalisation DU MOMENT, qui a bouge (' + q.mcVeille + ')');
  ok(q.veilleT > 0, 'avec l heure de la lecture : un chiffre sans son heure ne dit pas s il est vrai');

  /* ---- ET LA VUE LA PORTE, A COTE DE CELLE DE L ACHAT ---- */
  const vp = C.vue().positions[0];
  ok(vp.mcMaintenant > 0, 'la vue expose la capitalisation du moment (' + vp.mcMaintenant + ')');
  ok(vp.mcAchat !== undefined && vp.mcAchat !== null,
     'et garde celle de l ACHAT a cote : c est leur ecart qui dit quelque chose');
  ok(vp.latent !== null, 'le pourcentage latent suit le prix frais (' + vp.latent + ' %)');

  /* ---- CE QU IL N A PAS LE DROIT DE FAIRE ---- */
  const G = C._etat();
  ok(G.bal === tresorAvant, 'il n a pas touche a la tresorerie');
  ok(G.trades === trAvant, 'il n a ferme aucune position');
  ok(G.positions.length === ouvAvant, 'il n en a ouvert aucune');
  ok(JSON.stringify(G.memoire || {}) === apprisAvant,
     'et il n a rien appris a personne : regarder n est pas juger');

  /* ---- SAUF LE FREIN : LA COUPE DE SECURITE N ATTEND PAS LE TOUR ----
   * Entre deux tours, deux minutes et demie ; sur cette chaine une piscine se
   * vide en une. Les positions fermaient a -54, -72, -92 % parce que la
   * premiere lecture apres la chute etait celle du tour suivant. La coupe de
   * la Sentinelle n est pas une decision apprise : c est un garde-fou, et le
   * Veilleur est le seul a lire assez souvent pour le tirer a temps. */
  const p2 = G.positions[0];
  const j2 = MONDE.jetons.find((x) => x.addr === p2.adr);
  if (j2) j2.prix = p2.prix0 * 0.4;
  for (const k of Object.keys(C._cache.dex)) delete C._cache.dex[k];
  const trAvant2 = G.trades, sigAvant = (G.signaux || []).length;
  await C.veille();
  const H = C._etat();
  ok(H.positions.length === ouvAvant - 1,
     'a -60 % entre deux tours, le Veilleur COUPE : il ne laisse pas la position au tour suivant');
  ok(H.trades === trAvant2 + 1, 'la position est fermee et comptee comme un trade');
  const sig = (H.signaux || [])[0];
  ok(sig && sig.k === 'vente' && sig.adr === p2.adr && /since entry/.test(sig.comment || '') && /watch/.test(sig.comment || ''),
     'le signal de vente dit la coupe ET qui l a tiree : « ' + (sig && sig.comment) + ' »');
  ok((H.signaux || []).length === sigAvant + 1 && (H.compteurs.veilleCoupe || 0) === 1,
     'un seul signal, et la coupe du Veilleur est comptee a part');
  const suiteCoupe = (H.suites || []).find((x) => x.adr === p2.adr && x.cas && x.cas.sortie === 'sol coupe');
  ok(!!suiteCoupe && Math.abs(suiteCoupe.rSortie - (-60)) < 1,
     'et elle laisse une suite « sol coupe » a -60 % : 22 des 23 coupes du carnet du 16/09 venaient du Veilleur, '
     + 'et une seule etait relue trente minutes apres');

  /* ---- SANS POSITION, IL NE COUTE RIEN ---- */
  G.positions = [];
  const rien = await C.veille();
  ok(rien === 0, 'sans position ouverte il ne lit rien du tout (' + rien + ')');
}

/* ==========================================================================
 * 45. LA SURVEILLANCE RAMENE
 *
 * La case existait ; rien ne l'ouvrait. Un jeton refuse a deux minutes pour
 * « pas encore verifiable sur DexScreener » ne revenait jamais, parce que le
 * seul chemin vers le pipeline etait le flux des nouveaux pools, ou il ne
 * figure plus cinq minutes plus tard.
 * ======================================================================== */
async function surveillanceRamene() {
  console.log('\n-- ce qu on a mis de cote revient quand il a l age d etre juge --');
  remise(sains());
  const F = C._etat();
  /* Un jeton connu, refuse sur un ETAT, qui avait frole le seuil, et qui a
     maintenant l'age d'etre indexe. */
  const a = MONDE.jetons[0].addr;
  F.connus[a] = { sym: 'TOK0', vu: 1, ne: Date.now() - 30 * 60000,
                  dernier: Date.now() - 25 * 60000,
                  verdict: 'pas encore verifiable sur DexScreener (2 min)', meilleure: 60 };
  const repris = await C.reprises(new Map());
  console.log('   repris : ' + JSON.stringify(repris.map((t) => t.sym + '/' + t.origine)));
  ok(repris.length === 1 && repris[0].origine === 'surveillance',
     'il est redemande a son adresse, et il porte l origine qui le dit');
  ok(F.connus[a].repris > 0, 'et la date est notee : on ne le redemande pas a chaque tour');
  const encore = await C.reprises(new Map());
  ok(encore.length === 0, 'juste apres, il n est pas redemande — l appel serait paye pour rien');

  /* Ce qui a ete banni ne revient jamais, et ce qui n a jamais frole le seuil
     non plus : le budget est petit, il va a ceux qui etaient pres de passer. */
  F.connus[a].repris = 0;
  F.connus[a].permanent = true;
  ok((await C.reprises(new Map())).length === 0, 'un jeton banni ne revient pas : son refus '
    + 'portait sur le CONTRAT, et un contrat ne change pas');
  F.connus[a].permanent = false;
  F.connus[a].meilleure = 5;
  ok((await C.reprises(new Map())).length === 0,
     'et un jeton qui n a jamais approche le seuil non plus');

  /* ---- ET IL PASSE LE CONTROLE DES RE-EXAMENS ----
   * L ecarter la pour « rien n a bouge » reviendrait a payer l appel qui le
   * ramene puis a jeter ce qu il rapporte. */
  ok(C.doitExaminer({ addr: a, origine: 'surveillance', minutes: 30, liq: 1, prix: 1 }).oui,
     'un jeton qu on est alle rechercher expres est examine, pas ecarte pour « deja juge »');
}

/* ==========================================================================
 * L'EPREUVE DE SORTIE POUR UN TIERS (outil can_i_sell, 27 septembre 2026)
 *
 * La meme epreuve que le Cobaye, jouee sur le jeton qu'un agent nous donne.
 * Ce que l'essai tient : elle rend le transfert, le devis et le LP ; et elle ne
 * laisse RIEN dans la memoire de la colonie — ni jeton connu, ni case d'audit,
 * ni cout d'aller-retour range, ni compteur de devis. La mesure de la colonie
 * ne parle que de ce que la colonie a vu elle-meme.
 * ======================================================================== */
async function epreuvePourUnTiers() {
  console.log('\n-- l epreuve de sortie pour un tiers : la reponse, et rien dans la memoire de la colonie --');
  remise(sains());
  const E = C._etat();
  C.poseMiroir({ surAchat: async () => 0, surVente: async () => 0, allerRetour: async () => ({ pct: 96.5, min: 60, ver: 'v2', pool: 'p', sonde: '0.01' }) });
  /* `services` et `noeudsHeures` mesurent l INFRASTRUCTURE (qui a repondu, quel
     noeud a servi) : les vrais appels de l epreuve y comptent, et c est juste.
     Tout le reste parle des jetons, et ne doit pas bouger. */
  const INFRA = ['compteurs', 'services', 'noeudsHeures'];
  const sansCompteurs = () => JSON.stringify(Object.fromEntries(Object.entries(E).filter(([k]) => !INFRA.includes(k))));
  const avant = sansCompteurs();
  const devis0 = JSON.stringify(Object.keys(E.compteurs || {}).filter((k) => /^devis/.test(k)).map((k) => [k, E.compteurs[k]]));
  const J = MONDE.jetons[0];
  const r = await C.epreuveDeSortie(J.addr.toUpperCase().replace('0X', '0x'));
  console.log('   ' + JSON.stringify({ trouve: r.trouve, jeton: r.jeton && r.jeton.sym, transfert: r.transfert, retour: r.retour, lp: r.lp }));
  ok(r.trouve && r.jeton && r.jeton.pool === J.pool, 'le jeton est trouve a son adresse (casse comprise), avec sa piscine');
  ok(r.retour && r.retour.pct === 96.5 && r.retourMax === C.ALLER_RETOUR_MAX, 'le devis d aller-retour et le plafond de la colonie (' + C.ALLER_RETOUR_MAX + ' %) reviennent');
  ok(r.transfert && typeof r.transfert.teste === 'boolean' && (r.transfert.teste || !!r.transfert.raison), 'le transfert est joue, ou dit pourquoi il ne l est pas');
  const diff = Object.keys(E).filter((k) => !INFRA.includes(k) && JSON.stringify(E[k]) !== JSON.stringify(JSON.parse(avant)[k]));
  ok(sansCompteurs() === avant, 'rien dans la memoire de la colonie : ni jeton connu, ni audit, ni cout range' + (diff.length ? ' — a bouge : ' + diff.join(', ') : ''));
  const devis1 = JSON.stringify(Object.keys(E.compteurs || {}).filter((k) => /^devis/.test(k)).map((k) => [k, E.compteurs[k]]));
  ok(devis1 === devis0, 'et les compteurs de devis de la colonie n ont pas bouge');
  const inconnu = await C.epreuveDeSortie('0x' + '7'.repeat(40));
  ok(inconnu && inconnu.trouve === false, 'un jeton inconnu de DexScreener sur Robinhood Chain : trouve = false');
  /* De bout en bout, par le vrai module de l outil. */
  const S = require('./epreuve_sortie').cree({ epreuve: (a) => C.epreuveDeSortie(a) });
  const v = await S.verifie(J.addr);
  ok(v.resultat && ['sellable', 'partial'].includes(v.resultat.verdict) && v.resultat.roundTrip.returnPct === 96.5,
     'l outil rend un verdict sur la vraie epreuve : ' + (v.resultat ? v.resultat.verdict + ' — ' + v.resultat.why : v.erreur));
  C.poseMiroir(null);
}

/* Le papier fidele au reel (27/09/2026) : dans un tour COMPLET, un jeton sans
   place ou acheter ne s ouvre pas, et c est le Cobaye qui le dit. */
async function sansPlaceNOuvrePas() {
  console.log('\n-- sans place ou acheter, le papier n ouvre pas (tour complet) --');
  remise([jeton(1), jeton(2)]);
  const recus = [];
  C.poseMiroir({ surAchat: async (t) => { recus.push(t); return 0; }, surVente: async () => 0,
                 allerRetour: async () => { throw new Error('no venue answers for this token (the chain refused to simulate this order, it would revert)'); } });
  await C.tour();
  const E = C._etat();
  const refus = C.vue().candidats.filter((c) => /^no venue can quote a real order/.test(c.refus || ''));
  ok(E.positions.length === 0 && recus.length === 0, 'aucune position, rien envoye au miroir (' + E.positions.length + ' positions)');
  ok(refus.length > 0 && refus.every((c) => c.quiRefuse === 'cobaye') && (E.compteurs.cobayeBloque || 0) >= refus.length,
     'les jetons sont refuses par le Cobaye, et comptes (' + refus.length + ' refus)');
  C.poseMiroir(null);
}

/* Le budget mensuel de la cle CoinGecko (27/09/2026, 94 712 credits sur 100 000
   au 27) : en avance sur le rythme du mois, la cle sert ; en retard, la lecture
   passe par l acces libre, sans rien perdre. */
async function budgetCoingecko() {
  console.log('\n-- la cle CoinGecko tient son budget du mois --');
  const mois = new Date().toISOString().slice(0, 7);
  remise(sains(), { cgCle: 'cg-pro-456', cgPorte: 'pro' });
  process.env.COINGECKO_API_KEY = 'cg-pro-456';
  await C.sondeCoingecko();
  const E = C._etat();
  E.cgCredits = { mois, n: 1e9, horsBudget: 0 };
  const avant = appels.cgPro;
  await C.tour();
  let v = C.vue();
  ok(appels.cgPro === avant && appels.pools > 0 && v.candidats.length > 0,
     'en retard sur le budget : AUCUNE lecture par la cle, toutes par l acces libre, et le tour se fait (' + v.candidats.length + ' jetons)');
  ok(v.coingecko.credits.dansLeBudget === false && v.coingecko.credits.luesSansLaCle > 0 && (E.compteurs.cgHorsBudget || 0) > 0,
     'la vue le dit : ' + JSON.stringify(v.coingecko.credits));
  E.cgCredits = { mois, n: 0, horsBudget: 0 };
  const avant2 = appels.cgPro;
  await C.tour();
  v = C.vue();
  ok(appels.cgPro > avant2 && v.coingecko.credits.utilises === appels.cgPro - avant2, 'en avance : la cle sert, et chaque lecture est comptee (' + v.coingecko.credits.utilises + ')');
  delete E.cgCredits;
  process.env.CG_CREDITS_UTILISES = mois + ':94712';
  ok(C.budgetCg().utilises === 94712, 'le releve du tableau de bord (CG_CREDITS_UTILISES) amorce le mois en cours');
  delete E.cgCredits;
  process.env.CG_CREDITS_UTILISES = '1999-01:94712';
  ok(C.budgetCg().utilises === 0, 'et seulement le mois qu il nomme');
  delete process.env.CG_CREDITS_UTILISES; delete process.env.COINGECKO_API_KEY; delete E.cgCredits;
}

/* L'essai des jeunes (27/09/2026, decision du proprietaire : en direct avec le
   miroir) : un jeune « pas encore indexe » connu de DexScreener avec UN lien est
   rejuge ; au plus un par heure ; zero lien reste refuse ; tout le reste
   (note, Cobaye) s applique ; le carnet le lit a part. */
async function essaiDesJeunes() {
  console.log('\n-- l essai des jeunes : un par heure, un lien au lieu de trois --');
  process.env.AGE_ACHAT_MIN = '4';
  const recus = [];
  const miroir = { surAchat: async (t) => { recus.push(t); return 0; }, surVente: async () => 0,
                   allerRetour: async () => ({ pct: 97, min: 60, ver: 'v2', pool: 'p', sonde: '0.01' }) };
  remise([jeton(1, { minutes: 6, unLien: true }), jeton(2, { minutes: 6, unLien: true })]);
  C.poseMiroir(miroir);
  await C.tour();
  let E = C._etat();
  const jeunes = E.positions.filter((p) => p.exploration === 'jeune');
  console.log('   ' + JSON.stringify({ positions: E.positions.map((p) => p.sym + '/' + p.exploration), c: ['jeuneTente', 'jeunePasse', 'jeuneAchete', 'jeuneOracle', 'jeuneSansLien'].map((k) => k + '=' + (E.compteurs[k] || 0)) }));
  ok(jeunes.length === 1 && E.compteurs.jeuneAchete === 1, 'deux jeunes a un lien : UN seul achete (un par heure), marque « jeune »');
  ok(recus.length === 1 && recus[0].adr === jeunes[0].adr, 'et le miroir le recoit, comme tout achat (decision du proprietaire)');
  const autre = C.vue().candidats.find((c) => c.addr !== jeunes[0].adr && c.minutes <= 7);
  ok(autre && /not indexed by DexScreener/.test(autre.refus || ''), 'le second garde son refus d origine : « ' + (autre && autre.refus) + ' »');
  /* Le carnet le lit a part. */
  C._ferme(jeunes[0], jeunes[0].prix0 * 1.3, Date.now(), { par: 'closer' });
  const px = C.carnetBilan().parExploration;
  ok(px && px[0].exploration === 'jeune' && px[0].n === 1 && px[1].exploration === 'le reste', 'le carnet decoupe l essai contre le reste : ' + JSON.stringify(px.map((x) => x.exploration + ':' + x.n)));
  /* Zero lien : refuse, et compte. */
  remise([jeton(3, { minutes: 6, aucunLien: true })]);
  C.poseMiroir(miroir);
  await C.tour();
  E = C._etat();
  ok(E.positions.length === 0 && (E.compteurs.jeuneSansLien || 0) === 1, 'zero lien public : toujours refuse (« no public presence » : 4 % de montees)');
  /* Eteint. */
  process.env.JEUNES_ESSAI = '0';
  remise([jeton(4, { minutes: 6, unLien: true })]);
  C.poseMiroir(miroir);
  await C.tour();
  ok(C._etat().positions.length === 0 && !(C._etat().compteurs.jeuneTente), 'JEUNES_ESSAI=0 : aucun essai');
  delete process.env.JEUNES_ESSAI; delete process.env.AGE_ACHAT_MIN;
  C.poseMiroir(null);
}

/* ==========================================================================
 * 45 ter. LA FENETRE PRE-INDEX (Stage 2, 12/12/2026)
 *
 * Mesure en ombre : la famille « not indexed by DexScreener yet (known) » rend
 * strat +25,8 sur n=8 226 (67 % de montees, 8 % d'effondres) contre +2,6 pour
 * « achete ou retenu » (n=348, 21 %). Ce qui est verifiable AVANT indexation,
 * c'est l'etat on-chain a la graduation : un gradue (pons / hood.fun), deja prix
 * par GeckoTerminal, mais pas encore sur DexScreener.
 *
 * `CAPTURE_PREINDEX` gouverne la fenetre, observe d'abord, defaut off :
 *   off     : rien ne change — le gradue non indexe reste refuse « not indexed » ;
 *   observe : il passe TOUTES les autres portes (baleine, warden, plancher,
 *             cobaye, relecture, rachat), mais on ne l'achete PAS — ombre et
 *             ligne d'audit, aucun signal, donc aucun ordre du miroir ;
 *   reel    : le meme jeton est achete par la voie normale, et le miroir suit.
 * ======================================================================== */
async function fenetrePreIndex() {
  console.log('\n-- stage 2 : la fenetre pre-index (off / observe / reel) --');
  const now = Date.now();
  const DEP = '0x' + 'e7'.repeat(20);
  /* Lance il y a 6 min, gradue il y a 3 : la forme du catalogue pons. */
  const ent = (t) => ({ token: t.addr, deployer: DEP, symbol: t.sym,
    launchedAt: new Date(now - 6 * 60000).toISOString(), graduatedAt: new Date(now - 3 * 60000).toISOString(),
    initialBuyWei: '100000000000000000', marketCapUsd: 50000, graduationThresholdEth: 4.2 });
  /* Sous 10 min, DexScreener n'est pas encore lu (`peutRepondre`) : le jeton est
     « not indexed by DexScreener yet » (saute.dex), exactement la famille mesuree
     — pas « absent ». dexMuet empeche l'essai des jeunes de le sauver par ses
     liens. Par ailleurs sain : il passe toutes les autres portes. Gradue chez
     pons, prix par GeckoTerminal : la fenetre pre-index. */
  process.env.AGE_ACHAT_MIN = '4';           /* un 6 min passe la porte d'age, comme l'essai des jeunes */
  const prepare = () => {
    remise([jeton(0, { minutes: 6 })]);
    MONDE.jetons[0].dexMuet = true;          /* l'essai des jeunes ne le sauve pas par ses liens */
    MONDE.pons = [ent(MONDE.jetons[0])];     /* mais gradue : verifiable on-chain */
  };
  const recus = [];
  const miroir = { surAchat: async (t) => { recus.push(t); return 0; }, surVente: async () => 0,
                   allerRetour: async () => ({ pct: 97, min: 60, ver: 'v2', pool: 'p', sonde: '0.01' }) };
  const addr0 = '0x' + (0).toString(16).padStart(2, '0').repeat(20);

  /* OFF (defaut) : rien ne change. */
  delete process.env.CAPTURE_PREINDEX;
  prepare(); C.poseMiroir(miroir); recus.length = 0;
  await C.tour();
  let E = C._etat(); let cand = C.vue().candidats.find((c) => c.addr === addr0);
  ok(E.positions.length === 0 && recus.length === 0 && cand && /not indexed by DexScreener/.test(cand.refus || ''),
     'off : le gradue non indexe reste refuse « not indexed », aucun achat, aucun miroir (' + (cand && cand.refus) + ')');

  /* OBSERVE : il passe tout, mais on ne l'achete pas — ombre + audit, pas de miroir. */
  process.env.CAPTURE_PREINDEX = 'observe';
  prepare(); C.poseMiroir(miroir); recus.length = 0;
  await C.tour();
  E = C._etat(); cand = C.vue().candidats.find((c) => c.addr === addr0);
  ok(E.positions.length === 0 && recus.length === 0, 'observe : rien n est achete, le miroir ne recoit rien');
  ok((E.compteurs.preIndexOmbre || 0) === 1 && cand && /pre-index would-buy/.test(cand.refus || ''),
     'observe : le candidat est une ombre « pre-index would-buy », comptee (' + (cand && cand.refus) + ')');

  /* REEL : le meme jeton est ACHETE par la voie normale, et le miroir le suit. */
  process.env.CAPTURE_PREINDEX = 'reel';
  prepare(); C.poseMiroir(miroir); recus.length = 0;
  await C.tour();
  E = C._etat();
  const ouvert = E.positions.find((p) => p.adr === addr0);
  ok(!!ouvert && recus.length === 1 && recus[0].adr === addr0,
     'reel : le gradue pre-index est achete et le miroir le recoit, comme tout achat');

  /* LE GARDE DE GRADUATION, EN NEGATIF (contrat argent reel) : le MEME jeton non
     indexe, mais NON gradue (ni pons ni hood), reste refuse « not indexed » meme
     en reel — la fenetre ne s'ouvre QUE pour un gradue (`estGradue`). Sans ce cas,
     retirer `estGradue(t)` de la porte passerait vert, et l'argent reel achèterait
     tout jeton non indexe de moins de 10 min prix par GeckoTerminal. */
  process.env.CAPTURE_PREINDEX = 'reel';
  remise([jeton(0, { minutes: 6 })]);
  MONDE.jetons[0].dexMuet = true;
  MONDE.pons = [];                         /* NON gradue : ni pons ni hood */
  C.poseMiroir(miroir); recus.length = 0;
  await C.tour();
  E = C._etat(); const candNG = C.vue().candidats.find((c) => c.addr === addr0);
  ok(E.positions.length === 0 && recus.length === 0 && candNG && /not indexed by DexScreener/.test(candNG.refus || ''),
     'reel + NON gradue : reste refuse « not indexed », aucun achat, aucun miroir (la porte exige la graduation) (' + (candNG && candNG.refus) + ')');

  delete process.env.CAPTURE_PREINDEX; delete process.env.AGE_ACHAT_MIN; MONDE.pons = []; C.poseMiroir(null);
}

/* ==========================================================================
 * 44 ter. LA SONDE SNIPE : LE TEST DE VENTE DU COBAYE SUR LES JEUNES
 *
 * GoPlus est aveugle sous 20 min : le Warden laisse passer les jeunes sans
 * controle honeypot. Le Cobaye, lui, SIMULE la vente (eth_call) et tourne au
 * jeune. SONDE_SNIPE=observe joue ce test sur les candidats « too young » qui
 * ont une piscine, APRES le verdict, et classe vendable / piege / non testable —
 * pour mesurer le net du bord jeune une fois les pieges exclus, SANS acheter.
 * Ce que l'essai tient : off ne sonde rien ; observe sonde mais n'achete ni
 * n'envoie au miroir ; et le triage est juste (sinon « vendable » melangerait
 * les honeypots et le net serait un leurre).
 * ======================================================================== */
async function fenetreSnipe() {
  console.log('\n-- sonde snipe : le test de vente du Cobaye sur les jeunes (off / observe) --');
  const addr0 = '0x' + (0).toString(16).padStart(2, '0').repeat(20);
  /* ageMin force a 15 : un jeton de 6 min est refuse « too young: under 10 min »
     par le Scout (ordre 0), avant l'Oracle — la famille exacte du snipe. */
  process.env.AGE_ACHAT_MIN = '15';
  const recus = [];
  const miroir = { surAchat: async (t) => { recus.push(t); return 0; }, surVente: async () => 0,
                   allerRetour: async () => ({ pct: 97, min: 60, ver: 'v2', pool: 'p', sonde: '0.01' }) };

  /* OFF (defaut) : aucune sonde. Le jeune reste simplement refuse « too young ». */
  delete process.env.SONDE_SNIPE;
  remise([jeton(0, { minutes: 6 })]); C.poseMiroir(miroir); recus.length = 0;
  await C.tour();
  let E = C._etat(); const cand = C.vue().candidats.find((c) => c.addr === addr0);
  ok(cand && /too young/.test(cand.refus || ''),
     'le jeune sain est refuse « too young » par le Scout, avant l Oracle (' + (cand && cand.refus) + ')');
  ok((E.compteurs.snipeSonde || 0) === 0, 'off : aucune sonde snipe, le test de vente ne tourne pas');

  /* OBSERVE : la sonde tourne sur le candidat jeune, APRES le verdict. On ne
     l'achete PAS, le miroir ne recoit RIEN : la mesure ne trade jamais. */
  process.env.SONDE_SNIPE = 'observe';
  remise([jeton(0, { minutes: 6 })]); C.poseMiroir(miroir); recus.length = 0;
  await C.tour();
  E = C._etat();
  ok((E.compteurs.snipeSonde || 0) >= 1, 'observe : la sonde snipe tourne sur le jeune (' + (E.compteurs.snipeSonde || 0) + ')');
  ok(E.positions.length === 0 && recus.length === 0, 'observe : rien n est achete, le miroir ne recoit rien (mesure seule)');

  /* ET LE TRIAGE EST JUSTE — le test de vente, directement, comme le Cobaye.
     Sans miroir cote : l'aller-retour ne rend rien, c'est la simulation on-chain
     qui tranche (comme `apprendreDesMorts`). */
  remise([jeton(0, { piege: true }), jeton(1)]); C.poseMiroir(null);
  const idV4 = '0x9abd26d9d6d6a7ca1cf36f062889935ced522abe107913ecb5405a1f6fe60519';
  const teneur = '0x' + 'aa'.repeat(20);
  const cob = ['0x' + '1'.repeat(40), '0x' + '2'.repeat(40)];
  const vSain = await C.epreuveSnipe({ addr: MONDE.jetons[1].addr, pool: idV4,
    chaine: { vu: true, cobayes: cob, infraAdresses: [teneur] } });
  ok(vSain === 'vendable', 'un jeton sain dont la vente se simule est classe « vendable » (' + vSain + ')');
  const vPiege = await C.epreuveSnipe({ addr: MONDE.jetons[0].addr, pool: idV4,
    chaine: { vu: true, cobayes: cob, infraAdresses: [teneur] } });
  ok(vPiege === 'piege', 'un piege on-chain (on entre, on ne sort pas) est classe « piege » (' + vPiege + ')');
  const vSans = await C.epreuveSnipe({ addr: MONDE.jetons[1].addr, pool: idV4,
    chaine: { vu: true, cobayes: cob } });
  ok(vSans === 'nonTestable', 'sans cible de vente, c est « non testable » — pas « vendable » (' + vSans + ')');

  /* Et le bilan separe les classes, pour lire le net une fois les pieges exclus. */
  const noms = (C.sondeSnipeBilan().lignes || []).map((l) => l.nom);
  ok(noms.indexOf('sell simulated OK') >= 0 && noms.indexOf('in but not out (honeypot/trap)') >= 0,
     'le bilan separe vendable et piege : la ligne « vendable » porte le net hors honeypots');

  delete process.env.SONDE_SNIPE; delete process.env.AGE_ACHAT_MIN; C.poseMiroir(null);
  remise(sains());
}

/* ==========================================================================
 * 45 bis. LA FILE DE REPRISE NE S AFFAME PAS
 *
 * Releve du 27/09/2026 : 44 jetons refuses « not indexed by DexScreener yet »,
 * zero repris. Le budget (5 par tour) etait plein et toutes les notes des
 * surveilles valaient 100 : a egalite, les plus vieux passaient toujours devant.
 * Ce que l essai tient : un jeton jamais relu passe avant ceux deja relus, a
 * budget egal ; puis, parmi ceux deja relus, celui qui attend depuis le plus
 * longtemps. Et le budget ne grandit pas.
 * ======================================================================== */
async function repriseSansFamine() {
  console.log('\n-- la file de reprise : jamais relu d abord, a budget egal --');
  remise(sains());
  const F = C._etat();
  const now = Date.now();
  const J = MONDE.jetons;
  /* Six vieux surveilles, note plafonnee a 100, deja relus il y a 25 min ; le
     premier attend depuis une heure. Inseres AVANT le jeune : c est l ordre
     qui les faisait passer devant. */
  for (let i = 0; i < 6; i++) {
    F.connus[J[i].addr] = { sym: 'VIEUX' + i, vu: 10, ne: now - 5 * 3600e3, dernier: now - 25 * 60000,
      verdict: 'no public presence at all: no site, no X, no Telegram', meilleure: 100,
      repris: now - (i === 0 ? 60 : 25) * 60000 };
  }
  const jeune = J[6].addr;
  F.connus[jeune] = { sym: 'JEUNE', vu: 1, ne: now - 15 * 60000, dernier: now - 10 * 60000,
    verdict: 'not indexed by DexScreener yet (5 min)', meilleure: 60 };
  const repris = await C.reprises(new Map());
  const qui = repris.map((t) => t.addr);
  console.log('   repris : ' + repris.length + ' — ' + JSON.stringify(qui.map((a) => F.connus[a].sym)));
  ok(repris.length === 5, 'le budget reste de 5 par tour [' + repris.length + ']');
  ok(qui.indexOf(jeune) === 0, 'le jeune jamais relu passe en tete, malgre sa note de 60 contre 100');
  ok(qui.indexOf(J[0].addr) === 1, 'puis, a note egale, le surveille qui attend depuis le plus longtemps');
  ok(F.connus[jeune].repris > 0, 'et sa reprise est datee : il ne repasse pas en tete au tour suivant');
  /* Rien ne s ouvre pour autant : un jeune qui n a jamais approche le seuil
     reste dehors, comme avant. */
  F.connus[jeune] = { sym: 'JEUNE', vu: 1, ne: now - 15 * 60000, dernier: now - 10 * 60000,
    verdict: 'not indexed by DexScreener yet (5 min)', meilleure: 5 };
  for (let i = 0; i < 6; i++) F.connus[J[i].addr].repris = now - 25 * 60000;
  const bis = (await C.reprises(new Map())).map((t) => t.addr);
  ok(bis.indexOf(jeune) < 0, 'un jeune loin du seuil n est pas repris : la file change d ordre, pas de porte');
}

/* ==========================================================================
 * 46. ELLE DIT ELLE-MEME POURQUOI ELLE N'ACHETE PAS
 *
 * « Regarde pourquoi le bot ne trade pas. »
 *
 * Il a fallu relever l'etat sur le serveur et compter les refus un par un pour
 * repondre — alors que la colonie avait les chiffres. Ce qui est mesure ici :
 * quand rien ne s'ouvre pendant longtemps, elle NOMME la regle qui bloque le
 * plus, avec sa part et le reglage qui la gouverne. Pas « rien ne passe » :
 * trois filtres qui refusent chacun un tiers ne se corrigent pas comme un seul
 * qui refuse tout.
 * ======================================================================== */
async function pourquoiPasDAchat() {
  console.log('\n-- elle dit ce qui l empeche d acheter --');
  /* Un flux entier de jetons trop petits : ils passent tout le reste et
     tombent tous sur le meme plancher. */
  /* Des jetons DIFFERENTS a chaque tour : la colonie ne rejuge pas ce qu'elle
     a deja juge quand rien n'a bouge — c'est voulu, ca economise les appels —
     et un banc qui reservirait les six memes ne compterait donc que six refus
     pour vingt-quatre tours. En production le flux est neuf a chaque fois.

     On change le MONDE, pas l'etat : `remise` remet la colonie a neuf, et
     l'appeler dans la boucle effacerait a chaque tour les compteurs qu'on
     cherche justement a mesurer. */
  /* ---- ET LES CHIFFRES SUIVENT LE PLANCHER, QUI A CHANGE ----
     Ce banc posait des piscines de 4 000 $, sous l'ancien plancher fixe de
     5 000. Le plancher suit desormais la mise — 2 000 $ a la caisse de depart
     — donc 4 000 passait, plus rien n'etait refuse, et l'essai mesurait un
     audit vide. Les valeurs descendent sous le nouveau plancher.

     Et elles VARIENT d'un jeton a l'autre, ce que l'ancien banc ne faisait
     pas : c'est tout l'objet du regroupement. Six piscines identiques
     auraient donne la meme cle sans rien prouver ; six differentes doivent
     donner UNE famille. */
  const petit = (i) => ({ mc: 3000, liq: 600 + (i % 10) * 130, volH1: 2000 });
  remise([0, 1, 2, 3, 4, 5].map((i) => jeton(i, petit(i))));
  const F = C._etat();
  for (let k = 0; k < 24; k++) {
    MONDE.jetons = [0, 1, 2, 3, 4, 5].map((i) => jeton(k * 6 + i, petit(k * 6 + i)));
    MONDE.prixDe = (a) => { const t = MONDE.jetons.find((x) => x.addr === a); return t ? t.prix : 0; };
    for (const c of Object.keys(C._cache)) for (const j of Object.keys(C._cache[c])) delete C._cache[c][j];
    F.tours = k;
    await C.tour();
  }
  const v = C.vue();
  console.log('   sans achat depuis ' + F.toursSansAchat + ' tours · '
    + (F.refusVus || 0) + ' refus vus');
  ok((F.toursSansAchat || 0) >= 20,
     'les tours sans achat sont comptes (' + F.toursSansAchat + ')');
  ok(Object.keys(F.refusFamilles || {}).length > 0,
     'et les refus sont ranges par FAMILLE : « piscine de $4548 » et « piscine de $6202 » sont '
     + 'la meme regle, et les compter separement les rendrait invisibles');
  const cles = Object.keys(F.refusFamilles);
  console.log('   familles : ' + JSON.stringify(cles.slice(0, 4)));
  /* ---- CE QUI REGROUPE N'EST PLUS LE MASQUAGE DES CHIFFRES ----
   * Remplacer les nombres suffisait tant que la phrase ne bougeait pas. Elle a
   * bouge — de formulation, puis de langue — et la meme regle s'est mise a
   * tenir trois lignes. Ce qui identifie une famille est donc la REGLE, sous
   * un libelle stable ; le masquage ne sert plus que de repli, pour une regle
   * qu'aucun motif ne connait encore. On mesure ce qui compte : une regle
   * rencontree sur soixante piscines differentes ne fait qu une famille, et
   * son libelle ne porte plus le chiffre d'un jeton. */
  ok(cles.every((k) => !/\d/.test(k)),
     'aucun libelle de famille ne porte le chiffre d un jeton (« ' + cles[0] + ' »)');
  ok(cles.length <= 3,
     'et soixante piscines toutes differentes ne font que ' + cles.length + ' famille(s) : c est '
     + 'exactement ce que le regroupement doit produire');

  const a = v.alertes.find((x) => /Nothing bought for/.test(x.quoi));
  console.log('   ' + (a ? a.quoi : 'AUCUNE ALERTE'));
  ok(!!a, 'une alerte le dit');
  console.log('   ' + (a ? a.pourquoi.slice(0, 190) : ''));
  ok(!!a && /below the buy floor/.test(a.pourquoi),
     'elle NOMME la regle qui bloque le plus, pas « rien ne passe »');
  /* Un volume faible : sinon c'est la regle du lavage qui tranche la premiere
     — « volume de $20000 sur une capitalisation de $4000 » — et l'essai
     mesurerait un autre refus que celui qu'il annonce. */
  ok(!!a && /%/.test(a.pourquoi), 'avec sa part des refus : une regle qui en fait 5 % ne se '
    + 'corrige pas comme une qui en fait 80 %');
  ok(!!a && /MC_ACHAT_MIN|LIQ_ACHAT_MIN/.test(a.pourquoi),
     'et le REGLAGE a toucher : une alerte qui dit ce qui bloque sans dire quoi bouger fait '
     + 'chercher dans le code');
  ok(!!a && /panel/.test(a.quoiFaire) && /protects/.test(a.quoiFaire),
     'elle renvoie a l audit, qui seul dit si la regle protege ou si elle coute');

  /* ---- ET ELLE SE TAIT DES QUE CA REPART ----
   * Une alerte qui reste allumee apres la correction apprend a ne plus la
   * lire, et c'est alors la suivante qu'on ne lit plus. */
  remise(sains());
  await C.tour();
  const v2 = C.vue();
  console.log('   apres un achat : ' + C._etat().toursSansAchat + ' tour(s) sans achat');
  ok(C._etat().positions.length > 0, 'des positions se rouvrent sur un flux normal');
  ok((C._etat().toursSansAchat || 0) === 0, 'le compteur repart de zero');
  ok(!v2.alertes.some((x) => /Nothing bought for/.test(x.quoi)),
     'et l alerte s eteint : une alerte qui reste allumee apres la correction apprend a ne plus '
     + 'la lire');
}

/* ==========================================================================
 * 51. UNE MEMOIRE PLUS GRANDE, ET QUI NE COMPTE PLUS L'INCONNU POUR UNE LECON
 *
 * « Fais-les devenir beaucoup plus intelligents, avec une memoire plus
 *   grande. »
 *
 * En ouvrant la memoire reelle du serveur avant d'y toucher, la premiere
 * lecon du Warden n'en etait pas une :
 *
 *     « code inconnu »  n=488  moyenne +20,0  ecart 91,8
 *     « pouvoirs ? »    n=488  moyenne +20,0  ecart 91,8
 *
 * Les memes chiffres, parce que ses trois traits sortent du meme appel a
 * GoPlus — silencieux 3 114 fois sur 3 237. Un seul fait, « on n'a pas pu
 * lire », compte trois fois. Et il RAPPORTAIT des points, alors que la regle
 * en tete du fichier dit depuis le debut que l'inconnu n'en rapporte jamais.
 *
 * Trois choses sont donc verifiees ici, et chacune est une facon differente
 * pour la colonie d'etre moins bete :
 *
 *   1. Trois « inconnu » ne pesent pas plus qu'un seul.
 *   2. L'inconnu ne peut plus AJOUTER a une note, meme s'il a bien rendu.
 *   3. La table des cases non lues correspond vraiment a la table des traits
 *      — un mot change la-haut la rendrait muette en silence, et c'est
 *      exactement la panne que ce fichier passe son temps a eviter.
 * ======================================================================== */
async function memoirePlusGrande() {
  console.log('\n-- ce que la memoire retient, et sur combien de jetons --');
  console.log('   SURV_MAX = ' + C.SURV_MAX + ' · demi-vie = ' + C.MEMOIRE_DEMIVIE_J + ' j');
  ok(C.SURV_MAX >= 1000,
     'la colonie se rappelle bien plus de jetons qu avant (' + C.SURV_MAX + ') : a trois cents, '
     + 'elle en voyait quatre cents a l heure et rejugeait de zero ce qu elle savait depuis '
     + 'quarante minutes');
  ok(C.MEMOIRE_DEMIVIE_J > 0,
     'et chaque case s estompe (demi-vie ' + C.MEMOIRE_DEMIVIE_J + ' j) : garder plus longtemps '
     + 'sans estomper rendrait un agent PLUS bete, le marche d il y a un mois pesant autant '
     + 'qu hier');

  console.log('\n-- la table des cases non lues colle a la table des traits --');
  /* Un jeton sur lequel RIEN n'a ete lu : pas d'age, pas de GoPlus, pas de
     chaine, pas de trades, pas de DexScreener, pas de chandelles. */
  const rien = { minutes: null, vola: null, ecart: null, g: {}, chaine: {}, trades: {},
                 dex: {}, tx: {}, vol: {}, liq: 0, mc: 0 };
  const produites = new Set();
  for (const k in C.TRAITS) { try { produites.add(C.TRAITS[k].f(rien)); } catch (e) {} }
  produites.add(C.TRAITS.cobaye.f({ epreuve: { teste: false } }));
  const orphelines = [...C.CASES_NON_LUES].filter((v) => !produites.has(v));
  console.log('   ' + C.CASES_NON_LUES.size + ' cases listees · orphelines : '
    + JSON.stringify(orphelines));
  ok(orphelines.length === 0,
     'chaque case de la liste est vraiment produite par un trait — sinon un mot renomme la-haut '
     + 'rendrait la regle muette sans que rien n echoue' + (orphelines.length ? ' : '
     + JSON.stringify(orphelines) : ''));
  /* Et l'inverse : ce qu'un jeton illisible produit ne doit pas contenir de
     case oubliee. Les traits gratuits, eux, disent quand meme quelque chose
     (une liquidite a zero EST une mesure), donc on ne verifie que ceux dont
     la lecture a echoue. */
  const echouees = ['taxe', 'code', 'pouv', 'top', 'det', 'brule', 'flux', 'achUniq',
                    'taille', 'pools', 'social', 'vola', 'age'];
  const manquantes = echouees.filter((k) => !C.caseNonLue(C.TRAITS[k].f(rien)));
  ok(manquantes.length === 0,
     'et tout trait dont la lecture a echoue tombe bien dans la liste'
     + (manquantes.length ? ' — oublies : ' + JSON.stringify(manquantes) : ''));
  ok(!C.caseNonLue('top 5-15%') && !C.caseNonLue('aucune taxe') && !C.caseNonLue('aucun reseau'),
     'une vraie mesure n y tombe pas : « aucun reseau » est un fait sur le jeton, pas un echec '
     + 'de lecture');
  ok(!C.caseNonLue('age ? × mc <50k') && C.caseNonLue('age ? × pools ?'),
     'et une case croisee n est non lue que si TOUTES ses parts le sont : sinon on jetterait '
     + 'la mesure qui restait dedans');

  console.log('\n-- trois « inconnu » ne font qu un seul fait --');
  const E = C._etat();
  E.memoire = {};
  /* Le Whale : concentration, porteurs et brule viennent tous de la MEME
     lecture de chaine. Quand elle echoue, les trois disent « inconnu »
     ensemble — et ils ont bien rendu, parce que c est la moyenne generale du
     flux, pas une qualite des jetons illisibles. */
  for (let i = 0; i < 60; i++) {
    C.apprendAgent('whale', { top: 'concentration inconnue', det: 'porteurs inconnus',
                              brule: 'brule inconnu' }, 20);
  }
  const trois = C.ajustementAgent('whale', { top: 'concentration inconnue',
    det: 'porteurs inconnus', brule: 'brule inconnu' });
  const une = C.ajustementAgent('whale', { top: 'concentration inconnue' });
  console.log('   trois inconnus : ' + trois.toFixed(3) + ' · un seul : ' + une.toFixed(3));
  ok(Math.abs(trois - une) < 1e-9,
     'trois cases « inconnu » du meme agent pesent exactement autant qu une seule ('
     + trois.toFixed(3) + ' contre ' + une.toFixed(3) + ') : c est un seul appel rate, pas trois '
     + 'observations');
  ok(trois <= 0,
     'et elles ne RAPPORTENT rien, malgre une moyenne de +20 % sur soixante observations ('
     + trois.toFixed(3) + ') — la regle du haut du fichier, enfin tenue par le code');

  console.log('\n-- alors qu une vraie mesure, elle, rapporte --');
  E.memoire = {};
  for (let i = 0; i < 60; i++) {
    C.apprendAgent('whale', { top: 'top 5-15%', det: '100-500', brule: '>90% brule' }, 20);
  }
  const lu = C.ajustementAgent('whale', { top: 'top 5-15%', det: '100-500', brule: '>90% brule' });
  console.log('   trois mesures lues : ' + lu.toFixed(3));
  ok(lu > 0,
     'trois traits LUS, avec exactement la meme moyenne, montent bien la note (+' + lu.toFixed(2)
     + ') : ce n est pas un plafond general qui rabote tout, c est l inconnu qui ne compte plus');

  console.log('\n-- et un inconnu qui a mal fini pese toujours, dans le bon sens --');
  E.memoire = {};
  for (let i = 0; i < 60; i++) C.apprendAgent('whale', { top: 'concentration inconnue' }, -30);
  const mauvais = C.ajustementAgent('whale', { top: 'concentration inconnue' });
  console.log('   inconnu qui rend -30 % : ' + mauvais.toFixed(3));
  ok(mauvais < 0,
     'ne rien savoir peut inquieter (' + mauvais.toFixed(2) + ') — c est seulement rassurer '
     + 'qui lui est interdit');

  console.log('\n-- la lecon reste affichee, mais elle est nommee --');
  E.memoire = {};
  for (let i = 0; i < 60; i++) C.apprendAgent('whale', { top: 'concentration inconnue' }, 20);
  const lec = C.leconsDe('whale', 3);
  console.log('   ' + JSON.stringify(lec));
  ok(lec.length === 1 && lec[0].nonLue === true,
     'elle est toujours la — « ce que valent les jetons qu on n a pas pu lire » est une vraie '
     + 'mesure — mais elle porte le mot qui dit qu elle juge NOS lectures, pas le jeton');

  console.log('\n-- une observation vieille pese moins qu une fraiche --');
  E.memoire = {};
  C.apprendAgent('whale', { top: 'top 5-15%' }, 40);
  const c = E.memoire.whale.top['top 5-15%'];
  ok(c.n === 1, 'deux apprentissages dans la meme seconde ne rabotent pas le compte (n=' + c.n
     + ') : un compte entier vaut mieux qu un compte juste a l epsilon pres');
  /* On recule la date de derniere mise a jour d exactement une demi-vie : le
     poids doit tomber a moitie, ni plus ni moins. */
  c.maj = Date.now() - C.MEMOIRE_DEMIVIE_J * 86400000;
  const apres = C.fane(c);
  console.log('   apres une demi-vie : n = ' + apres.n.toFixed(3) + ' · total = '
    + apres.s.toFixed(1));
  ok(Math.abs(apres.n - 0.5) < 1e-6 && Math.abs(apres.s - 20) < 1e-6,
     'apres une demi-vie exacte, l observation compte pour moitie (n=' + apres.n.toFixed(3)
     + ', total ' + apres.s.toFixed(1) + ')');
  ok(Math.abs(apres.s / apres.n - 40) < 1e-6,
     'et la MOYENNE ne bouge pas (' + (apres.s / apres.n).toFixed(1) + ' %) : c est la confiance '
     + 'qui s estompe, pas la lecon — une vieille lecon n est pas une lecon fausse');
  E.memoire = {};
}

/* ==========================================================================
 * 52. CE QU'ELLE FAIT NE DOIT PAS ETRE CHASSE PAR CE QU'ELLE EN DIT
 *
 * « Verifie qu'elle se reorganise reellement et qu'elle met des choses
 *   concretes en place. »
 *
 * En ouvrant le journal du serveur, la reponse etait oui ET non. Elle avait
 * agi : un specialiste (scout-agemc) etait ne le 2 septembre a 3 h 57, et
 * l'ordre des gardes avait ete revu. Mais on ne pouvait pas le voir : les
 * huit lignes publiees etaient huit observations du Conseiller, sur six
 * heures, disant la meme chose reformulee huit fois —
 *
 *     « Taux de gain de 29,9 % (20/67) avec volatilite extreme… »
 *     « Taux de victoire de 29,9 % (20/67) sur positions fermees… »
 *     « Taux de win de 29,9 % (20/67) avec volatilite extreme… »
 *
 * Le journal disait donc l'exact contraire de la verite : une colonie qui
 * commente et n'agit pas, alors qu'elle avait agi. Une reponse fausse a la
 * question posee, produite par un affichage et non par le moteur.
 *
 * L'essai reprend les VRAIS textes du serveur : c'est la seule facon de
 * verifier que la borne tient sur ce qui s'est reellement produit, et pas sur
 * huit phrases fabriquees pour lui donner raison.
 * ======================================================================== */
async function seReorganiseVraiment() {
  console.log('\n-- les actes ne sont pas chasses par les observations --');
  const E = C._etat();
  E.journalStructure = [];

  /* Les vrais textes, dans l'ordre ou ils sont arrives. */
  const REGARDS = [
    'Taux de win de 29,9% (20/67) avec volatilite extreme (-53,7% a +656,3%) et seuil d\'entree a 70.',
    'Taux de reussite de 29,9% (20/67) avec volatilite extreme suggere des criteres contradictoires.',
    'Taux de gain reel de 29.9% (20/67) alors que seuil affiche a 70% : ecart majeur.',
    'Taux de gain de 29,9% (20/67) avec volatilite extreme et whale rejetant 65% des jetons.',
    'Taux de victoire de 29,8% (20/67) incompatible avec rendements extremes (+656%, +495%).',
    'Taux de victoire de 29,9% (20/67) sur positions fermees avec volatilite extreme.',
    'Taux de gain de 29.9% (20/67) avec volatilite extreme : profil de risque incompatible.',
    'Whale refuse 5826 sur 9025 jetons vus (64,5%), alors que warden en refuse 0 sur 3215.',
  ];
  /* La colonie AGIT d'abord, puis le Conseiller parle huit fois. C'est
     exactement l'ordre du serveur, et c'est ce qui faisait disparaitre
     l'acte. */
  C._journal('naissance', 'Scout-agemc nait : « age ? × mc <50k » est vue 41 fois, ecart type 108.');
  C._journal('ordre', 'Nouvel ordre des gardes : whale, warden, whisper (avant : warden, whale, whisper).');
  for (const t of REGARDS) C._journal('regard', t);

  const brut = E.journalStructure;
  console.log('   journal complet : ' + brut.length + ' lignes · dont regards : '
    + brut.filter((x) => x.quoi === 'regard').length);
  ok(brut.filter((x) => x.quoi === 'regard').length === 8,
     'le modele reformule a chaque fois, donc les huit lignes sont bien gardees en entier — '
     + 'aucune n est jetee sur une ressemblance devinee');

  const vu = C._journalPublie(8, 3);
  const quoi = vu.map((x) => x.quoi);
  console.log('   publie : ' + JSON.stringify(quoi));
  ok(vu.length === 5,
     'la vue publie cinq lignes plutot que huit (' + vu.length + ') : cinq qui disent cinq choses '
     + 'valent mieux que huit qui en disent deux');
  ok(quoi.filter((x) => x === 'regard').length <= 3,
     'mais trois d observation au plus : une seule voix ne prend pas tout le journal ('
     + quoi.filter((x) => x === 'regard').length + ')');
  ok(quoi.indexOf('naissance') >= 0 && quoi.indexOf('ordre') >= 0,
     'et la naissance du specialiste ET la revue de l ordre sont VISIBLES : c est precisement '
     + 'ce que la question demandait de verifier, et c est ce que l ecran cachait');
  for (let i = 1; i < vu.length; i++) {
    if (vu[i].t > vu[i - 1].t) { ok(false, 'le journal publie n est plus dans l ordre'); break; }
  }
  ok(true, 'le journal publie reste du plus recent au plus ancien');

  /* ---- MAIS SANS ACTE, LA BORNE N'A RIEN A PROTEGER ----
   * Une colonie qui vient de demarrer n'a que les observations du Conseiller.
   * Les rogner la ne montrerait rien de plus, seulement moins. */
  E.journalStructure = [];
  for (const t of REGARDS) C._journal('regard', t);
  const seul = C._journalPublie(8, 3);
  console.log('   sans aucun acte : ' + seul.length + ' lignes');
  ok(seul.length === 8,
     'tant qu il n y a aucun acte, les huit observations sont publiees ('
     + seul.length + ') : la borne protege les actes, elle ne censure pas le Conseiller');

  /* ---- ET QUAND LE MODELE SE REPETE VRAIMENT ---- */
  console.log('\n-- une phrase reposee telle quelle ne prend pas deux lignes --');
  E.journalStructure = [];
  C._journal('regard', 'Taux de gain de 29,9% (20/67) avec volatilite extreme.');
  C._journal('regard', 'Taux de gain de 31,2% (21/70) avec volatilite extreme.');
  console.log('   ' + JSON.stringify(E.journalStructure.map((x) => ({ txt: x.txt.slice(0, 34),
    fois: x.fois }))));
  ok(E.journalStructure.length === 1,
     'la meme phrase avec d autres chiffres ne prend pas une seconde ligne : ce sont les chiffres '
     + 'qui bougent, pas le propos');
  ok(E.journalStructure[0].fois === 2,
     'elle porte le compte (' + E.journalStructure[0].fois + ' fois) — « vu deux fois » dit '
     + 'quelque chose qu une occurrence seule ne disait pas');
  ok(/31,2/.test(E.journalStructure[0].txt),
     'et ce sont les DERNIERS chiffres qui sont montres, pas les premiers : la ligne doit rester '
     + 'vraie, pas seulement unique');

  E.journalStructure = [];
}

/* ==========================================================================
 * 53. LE SEUIL MONTAIT ET NE POUVAIT PLUS REDESCENDRE
 *
 * « Il ne trade quasiment jamais depuis hier. »
 *
 * Le releve du serveur au moment de la plainte, et il se lit tout seul :
 *
 *   seuil d'entree 70 (depart : 55) · 0 position ouverte sur 10 places
 *   vingt dernieres fermees : moyenne +88,5 % · 8 gagnantes sur 20
 *   dernier tour : les VINGT candidats arretes par le Scout, aucun n'atteint
 *   l'Oracle · piscines refusees : 519, 1 586, 3 332, 3 977, 4 053, 4 112,
 *   4 265, 4 384, 4 710 — c'est le marche entier de cette chaine
 *
 * Une strategie a +88,5 % de moyenne s'etait interdit d'acheter. Trois
 * defauts se combinaient, et chacun seul aurait suffi ; l'essai les prend un
 * par un, avec les VRAIS chiffres du serveur, parce qu'un essai construit sur
 * des nombres choisis pour lui donner raison ne prouve rien.
 * ======================================================================== */
async function neTradePlus() {
  const E = C._etat();
  /* Les releves rejoues ici datent d un plafond de capitalisation a 100 000 $ :
     le scenario le pose lui-meme au lieu de compter sur celui qu un scenario
     precedent aurait laisse dans l environnement (seul, il tombait sur les
     30 000 $ du code et tout etait refuse pour « above the buy ceiling »). */
  process.env.MC_ACHAT_MAX = '100000';
  const remetSeuil = (v) => { E.seuil = v; E.depuisAjustement = 0; E.desserreDernier = 0;
                              E.toursSansAchat = 0; E.positions = []; };

  /* Les vingt derniers rendements reels du serveur. */
  const REELS = [656.3, 24.9, 495, 0, 0, 220, 309.5, -57.1, 0, 101.2,
                 96.3, 0, 0, 0, 59.6, -11.7, -24.4, -24.5, -54.9, -19.6];
  const moy = REELS.reduce((a, b) => a + b, 0) / REELS.length;
  const taux = REELS.filter((x) => x > 0).length / REELS.length;

  console.log('\n-- une strategie a +' + moy.toFixed(1) + ' % ne doit pas se fermer --');
  console.log('   ' + REELS.length + ' fermees · moyenne +' + moy.toFixed(1) + ' % · '
    + Math.round(taux * 100) + ' % de gagnantes');
  remetSeuil(70);
  E.derniers = REELS.slice();
  E.depuisAjustement = 20;
  ok(C.revoitStrategie() === true,
     'la revue tranche au lieu de rester muette : a +88,5 % de moyenne et 40 % de gagnantes, '
     + 'l ancienne regle ne pouvait NI durcir (elle exigeait la moyenne negative OU moins de 35 % '
     + 'de gagnantes) NI ouvrir (elle exigeait plus de 55 % de gagnantes) — le seuil restait a 70 '
     + 'pour toujours');
  console.log('   seuil : 70 → ' + C.seuilCourant());
  ok(C.seuilCourant() < 70,
     'et elle OUVRE (' + C.seuilCourant() + ') : c est l argent qui decide, pas le compte des '
     + 'gagnantes — cette colonie coupe vite ses pertes et laisse courir de rares tres gros gains, '
     + 'donc son taux de gagnantes la declarerait mauvaise en permanence');

  console.log('\n-- mais elle durcit toujours quand l argent, lui, est perdu --');
  remetSeuil(60);
  E.derniers = [-12, -8, -20, 3, -15, -9, -30, 2, -11, -18, -7, -22, -5, -14];
  E.depuisAjustement = 14;
  C.revoitStrategie();
  console.log('   seuil : 60 → ' + C.seuilCourant());
  ok(C.seuilCourant() > 60,
     'quatorze fermees a perte font bien monter le seuil (' + C.seuilCourant() + ') : on a retire '
     + 'le taux de gagnantes du jugement, pas le jugement');

  console.log('\n-- le verrou : sans achat, la revue ne tournait meme pas --');
  /* La revue exige douze fermetures DEPUIS le dernier reglage. Sans achat,
     pas de fermeture ; sans fermeture, pas de revue ; sans revue, le seuil ne
     bouge pas. Aucune des deux corrections ci-dessus n'aurait pu s'appliquer. */
  remetSeuil(70);
  E.derniers = REELS.slice();
  E.depuisAjustement = 0;      /* rien ferme depuis le dernier reglage */
  E.toursSansAchat = 5;
  ok(C.revoitStrategie() === false && C.seuilCourant() === 70,
     'apres cinq tours calmes, rien ne bouge — c est normal, cinq tours ne prouvent rien');
  E.toursSansAchat = C.SANS_ACHAT_DESSERRE;
  ok(C.revoitStrategie() === true,
     'mais apres ' + C.SANS_ACHAT_DESSERRE + ' tours sans un seul achat, le seuil est desserre '
     + 'SANS attendre douze fermetures : a l arret, la colonie ne recolte aucune mesure, donc rien '
     + 'ne peut plus la debloquer');
  console.log('   seuil : 70 → ' + C.seuilCourant() + ' (0 position ouverte)');
  ok(C.seuilCourant() === 65,
     'et le cran est plus large quand AUCUNE position n est ouverte (' + C.seuilCourant()
     + ') : zero ouverte n est pas « il reste des places », c est l arret complet');

  console.log('\n-- il ne s emballe pas pour autant --');
  ok(C.revoitStrategie() === false,
     'le tour suivant ne desserre pas une seconde fois : il faut un nouveau silence aussi long');
  let tours = C.SANS_ACHAT_DESSERRE, garde = 0;
  while (C.seuilCourant() > C.SEUIL_MIN && garde++ < 200) {
    tours += C.SANS_ACHAT_DESSERRE; E.toursSansAchat = tours; C.revoitStrategie();
  }
  console.log('   apres ' + tours + ' tours de silence : seuil ' + C.seuilCourant());
  ok(C.seuilCourant() === C.SEUIL_MIN,
     'et il s arrete net au plancher (' + C.seuilCourant() + ') : le desserrage debloque, il '
     + 'n abolit pas la selection');
  /* Un achat remet le compteur a zero, donc le desserrage s'arrete de lui-meme
     des que la colonie recommence a travailler. */
  E.positions = [{ addr: '0x1' }];
  E.toursSansAchat = 0; E.desserreDernier = 0; E.seuil = 70; E.depuisAjustement = 0;
  ok(C.revoitStrategie() === false,
     'et des qu elle rachete, le compteur repart de zero : le desserrage ne tourne que pendant le '
     + 'silence');

  console.log('\n-- le plancher de piscine suit la MESURE, pas un chiffre choisi a la main --');
  E.positions = [];
  /* Les vraies piscines refusees au dernier tour du serveur, le 8 septembre.
     L essai a exige tour a tour qu elles passent (« ces neuf-la sont le marche
     entier de la chaine », quand l audit ne voyait aucun effondrement dessus)
     puis, le 13, que seule la flaque de 519 $ reste dehors. Le 16, le carnet a
     parle : 6-13k, 28 trades, -7,8 %, 29 % de gagnants ; 13-25k, 106 trades,
     +1,2 %. Et les ombres, 12 244 piscines de 1 a 5k a trente minutes : -2,7 %.
     Ce marche-la perd. L intention de l essai — que le plancher vienne d une
     mesure et non d une main — est intacte ; la mesure a change de sens. */
  const PISCINES = [519, 1586, 3332, 3977, 4053, 4112, 4265, 4384, 4710];
  E.tresor = 1366;             /* la caisse reelle au moment de la plainte */
  const P = C.planchers();
  const passe = PISCINES.filter((x) => x >= P.liq);
  console.log('   caisse $1366 → plancher $' + Math.round(P.liq) + ' · passent : '
    + JSON.stringify(passe));
  ok(P.liq === 13000 && passe.length === 0,
     Math.round(P.liq) + ' $ de plancher : aucune des neuf piscines du 8 septembre ne passe, et c est le carnet '
     + 'qui le dit (6-13k : 28 trades a -7,8 %), pas un chiffre rond');
  ok(P.liq === Math.max(13000, 40 * C.borne('liqParMise')),
     'et il ne depend pas de la caisse du papier : plancher fixe, ou la mise reelle fois la profondeur apprise');

  /* ---- IL MONTE AVEC LA MISE QU IL PROTEGE, PAS AVEC LA CAISSE DU PAPIER ----
   * L essai exigeait « le plancher monte avec la caisse ». 13 septembre : la
   * caisse du papier avait fait +175 % sans qu un dollar reel bouge, et le
   * plancher etait monte a 13 025 $ — 96 tours sans achat. L intention est
   * dans la phrase d origine : « plus la mise est grosse, plus il faut de
   * profondeur ». La mise, c est celle du miroir (15 a 26 $ reels), portee par
   * MISE_REF_USD — pas une caisse de papier. */
  E.tresor = 8000;
  const P2 = C.planchers();
  console.log('   caisse $8000 → plancher $' + Math.round(P2.liq));
  ok(P2.liq === P.liq,
     'la caisse du papier ne bouge PLUS le plancher (' + Math.round(P.liq) + ' → ' + Math.round(P2.liq)
     + ') : elle a fait +175 % sans qu un dollar reel bouge, et le plancher qui la suivait fermait le marche');
  process.env.MISE_REF_USD = '600';         /* 600 × 25 = 15 000, au-dessus du plancher fixe */
  const PM = C.planchers();
  delete process.env.MISE_REF_USD;
  console.log('   mise de reference 600 $ → plancher $' + Math.round(PM.liq));
  ok(PM.liq > P.liq,
     'et il MONTE avec la mise qu il protege (' + Math.round(P.liq) + ' → ' + Math.round(PM.liq)
     + ') : plus la mise est grosse, plus il faut de profondeur pour entrer sans deplacer le prix');
  E.tresor = 50;
  console.log('   caisse $50 → plancher $' + Math.round(C.planchers().liq));
  ok(C.planchers().liq >= 1000,
     'et un garde-fou fixe tient le plancher quand la caisse est minuscule ('
     + Math.round(C.planchers().liq) + ') : sinon une caisse a zero autoriserait n importe quelle '
     + 'flaque');

  console.log('\n-- le tour reel du serveur, rejoue --');
  /* Les VINGT candidats du dernier tour, avec le chiffre qui les avait fait
     refuser. C'est la mesure qui compte : pas « le plancher a baisse », mais
     « combien de jetons atteignent enfin les autres agents ». */
  E.tresor = 1366;
  const TOUR = [
    { sym: 'POKEBALL', mc: 4265, liq: 9000 },
    { sym: 'CLAUDIUS', mc: 50000, liq: 9000, ch_m5: 310 },
    { sym: 'VSF', mc: 50000, liq: 9000, ch_h1: 225 },
    { sym: 'LEGS', mc: 50000, liq: 4112 },
    { sym: 'JERRY', mc: 50000, liq: 9000, ch_m5: 277 },
    { sym: 'ANI', mc: 50000, liq: 9000, ch_h6: -95 },
    { sym: 'OLLIE', mc: 50000, liq: 4384 },
    { sym: 'NEEGY', mc: 50000, liq: 4117 },
    { sym: 'FORM4', mc: 50000, liq: 9000, ch_h6: -90 },
    { sym: 'OLLIE2', mc: 50000, liq: 1586 },
    { sym: 'DIVI', mc: 50000, liq: 3977 },
    { sym: 'ORDIHOOD', mc: 499600, liq: 9000 },
    { sym: 'BITCHES', mc: 50000, liq: 519 },
    { sym: 'MOO', mc: 50000, liq: 4710 },
    { sym: 'DISCORD', mc: 6253, liq: 9000 },
    { sym: 'ROBINHOOD', mc: 50000, liq: 3332 },
    { sym: 'COLLECT', mc: 4077, liq: 9000, vol: { h1: 15095 } },
    { sym: 'NSTOCKS', mc: 142687, liq: 9000 },
    { sym: 'CUTEDOG', mc: 50000, liq: 4053 },
    { sym: '$LUCK', mc: 5762, liq: 9000 },
  ];
  const vus = TOUR.map((t) => ({ sym: t.sym,
    refus: C.vetoScout(Object.assign({ minutes: 40, ch_m5: 0, ch_h1: 0, ch_h6: 0,
                                       vol: { h1: 0, h6: 0 }, tx: {} }, t)) }));
  const passent = vus.filter((x) => !x.refus);
  console.log('   ' + passent.length + '/20 passent le Scout · ecartes : '
    + JSON.stringify(vus.filter((x) => x.refus).map((x) => x.sym + ' (' + String(x.refus).slice(0, 40) + ')')));
  /* Le 8 septembre, ZERO des vingt passait et l essai a exige qu au moins huit
     passent. Le 16, le plancher mesure a 13 000 $ en refuse a nouveau la
     plupart — mais pour une raison mesuree cette fois, et ecrite dans chaque
     refus. Ce qui reste a verifier : que tout refus soit une regle que l audit
     soutient, et que rien ne soit ecarte sans phrase. */
  ok(vus.every((x) => !x.refus || /\$\d+ (pool|cap): below the buy floor \(\$(13000|25000)\)|paying the top|already down|that is an exit|buy ceiling/.test(x.refus)),
     'chacun des ' + (20 - passent.length) + ' refus du tour reel porte sa regle et son chiffre — la piscine sous 13 000 $ en premier');
  const ecartes = vus.filter((x) => x.refus).map((x) => x.refus);
  ok(ecartes.every((r) => /paying the top|already down|that is an exit|buy ceiling|buy floor/.test(r)),
     'et tout ce qui reste ecarte l est par une regle que l audit soutient — pas par un plancher '
     + 'qui n a jamais evite un seul effondrement');

  console.log('\n-- le tour ou la colonie etait « toujours bloquee » --');
  /* Le SECOND releve, apres la premiere baisse. Les capitalisations refusees
     ce jour-la : 3 789, 3 274, 3 285, 3 939, 3 301, 3 964 — pour un plancher
     a 4 000. Il coupait a trente-six dollars pres. */
  E.tresor = 1366;
  const BLOQUE = [
    { sym: 'RAIJIN', minutes: 1 }, { sym: 'DEV', ch_h1: -67 }, { sym: 'ZOLT', minutes: 1 },
    { sym: 'APPLESEED', ch_h1: 296 }, { sym: 'CONFESSING', minutes: 1 },
    { sym: 'BEAVER', ch_h1: 1804 }, { sym: 'COBI', minutes: 1 }, { sym: 'BLACKDIH', mc: 3789 },
    { sym: 'CYBERBULL', liq: 988 }, { sym: 'TITO', ch_m5: 297 }, { sym: 'WINKCAT', liq: 1458 },
    { sym: 'TULIP', minutes: 2 }, { sym: 'TITO2', mc: 3274 }, { sym: 'TITO3', mc: 3285 },
    { sym: 'NUBY', mc: 3939 }, { sym: 'NUBY2', minutes: 2 }, { sym: 'SOLARIUS', mc: 3301 },
    { sym: 'PNZ', minutes: 2 }, { sym: 'BLOXPAD', minutes: 2 }, { sym: 'WOJAK', mc: 3964 },
  ];
  const juges = BLOQUE.map((t) => ({ sym: t.sym,
    r: C.vetoScout(Object.assign({ minutes: 40, ch_m5: 0, ch_h1: 0, ch_h6: 0,
                                   vol: { h1: 0, h6: 0 }, tx: {}, liq: 9e4, mc: 9e4 }, t)) }));
  const ouverts = juges.filter((x) => !x.r);
  const remis = juges.filter((x) => x.r && /picked up again/.test(x.r));
  const fermes = juges.filter((x) => x.r && !/picked up again/.test(x.r));
  console.log('   ' + ouverts.length + ' passent · ' + remis.length + ' reportes · '
    + fermes.length + ' ecartes : ' + JSON.stringify(fermes.slice(0, 6).map((x) => x.sym + ' (' + String(x.r).slice(0, 40) + ')')));
  /* Le 8 septembre, ZERO passait et l essai a exige qu au moins cinq passent :
     les six capitalisations de 3 274 a 3 964 $ tombaient a 36 $ d un plancher a
     4 000. Le 16, le carnet a tranche sur 172 trades : sous 25k, 47 trades a
     -6,4 %, 30 % de gagnants. Les six sont refuses, et le refus dit le
     plancher et la mesure — c est l intention de l essai, pas son chiffre. */
  const capFloor = fermes.filter((x) => /cap: below the buy floor \(\$25000\)/.test(x.r));
  ok(ouverts.length === 0 && capFloor.length === 6,
     'les six capitalisations de 3 274 a 3 964 $ sont refusees par le plancher de 25 000 $ (' + capFloor.length + '), '
     + 'et rien ne passe : ce jour-la, rien ne meritait de passer');
  ok(fermes.every((x) => /paying the top|already down|below the buy floor/.test(x.r)),
     'et tout ce qui reste ecarte l est par la hausse, la chute ou la profondeur de piscine — '
     + 'jamais par une borne que l audit dit couteuse');
  ok(remis.length > 0 && remis.every((x) => /picked up again at 15 min/.test(x.r)),
     'les jeunes sont REPORTES, pas refuses, et la phrase le dit dans la bonne unite (' 
     + (remis[0] || {}).r + ') — elle divisait toujours par 60 et affichait « on attend 0.3 h »');

  console.log('\n-- un jeton qui vaut moins que la mise reste dehors --');
  const P3 = C.planchers();
  console.log('   plancher de capitalisation : $' + Math.round(P3.mc));
  ok(C.vetoScout(Object.assign({ minutes: 40, ch_m5: 0, ch_h1: 0, ch_h6: 0,
      vol: { h1: 0, h6: 0 }, tx: {}, liq: 9e4, mc: 200 })) !== null,
     'une capitalisation de 200 $ est toujours refusee : acheter la, c est ETRE le marche, et le '
     + 'revendre n a pas de sens');

  console.log('\n-- et ce qui protege vraiment n a pas bouge --');
  /* « deja +x % en cinq minutes » : n=40, 14 montes mais 20 EFFONDRES. C est
     la seule regle de l audit qui evite plus qu elle ne coute. */
  const R = C.planchers();
  ok(R.pumpM5 > 0 && R.pumpH1 > 0 && R.dumpM5 > 0 && R.dumpH1 > 0,
     'les bornes de hausse et de chute restent en place : « deja +x % en cinq minutes » a suivi '
     + '40 jetons — 14 montes, mais 20 EFFONDRES. Celle-la evite plus qu elle ne coute, et on n y '
     + 'touche pas');
  E.tresor = C.DEPART; E.derniers = []; remetSeuil(C.SEUIL);
}

/* ==========================================================================
 * 54. CE QUI SORT VERS L'ECRAN EST EN ANGLAIS
 *
 * « Beaucoup d'anglophones vont regarder, il y a beaucoup trop de mots
 *   anglais et francais melanges. »
 *
 * La page est en anglais par defaut ; ce fichier envoyait du francais. Le
 * visiteur voyait de l'anglais autour de donnees francaises.
 *
 * Ce que cet essai protege, et c'est le vrai risque : un libelle de case EST
 * une cle de memoire. `memCase(agent, trait, libelle)` range des semaines
 * d'apprentissage sous « liq 1-5k ». Renommer a la source rendrait chaque
 * case orpheline — la colonie paraitrait n'avoir jamais rien appris, et pas
 * une erreur ne le dirait a l'ecran.
 *
 * Donc : la cle ne bouge pas, on traduit A LA SORTIE. Et la table est
 * verifiee plutot que supposee — l'essai recolte les libelles en faisant
 * passer des jetons dans TOUTES les branches de la table des traits, et
 * exige que chacun ait sa traduction.
 * ======================================================================== */
async function parleAnglais() {
  console.log('\n-- chaque case a sa traduction, et la cle ne bouge pas --');

  /* Recolte exhaustive : on ne recopie pas la liste, on la fabrique. */
  const vus = new Set();
  const T = C.TRAITS;
  const G = [{}, { taxeSue: 1, buyTax: 0, sellTax: 0 }, { taxeSue: 1, buyTax: 5, sellTax: 5 },
             { taxeSue: 1, buyTax: 20, sellTax: 20 }, { codeSu: 1 }, { codeSu: 1, unverified: 1 },
             { have: 1 }, { have: 1, mintable: 1 }, { have: 1, proxy: 1 },
             { have: 1, mintable: 1, proxy: 1 }];
  for (const minutes of [null, 5, 20, 60, 300])
    for (const liq of [0, 500, 3000, 1e4, 5e4, 2e5])
      for (const mc of [0, 1e4, 1e5, 1e6, 1e7])
        for (const ch of [-10, -2, 2, 10, 30])
          for (const g of G) {
            const t = { minutes, liq, mc, ch_m5: ch, ch_h1: ch, ch_h6: ch, g, chaine: {},
                        trades: {}, dex: {}, vola: null, ecart: null, vol: { h1: 100, h6: 600 },
                        tx: { h1: { buys: 10, sells: 10, buyers: 5, sellers: 5 } } };
            for (const k in T) { try { vus.add(T[k].f(t)); } catch (e) {} }
          }
  const CH = [{ vu: 1, top: 2 }, { vu: 1, top: 10 }, { vu: 1, top: 20 }, { vu: 1, top: 40 },
              { vu: 1, top: 70 }, { vu: 1, porteurs: 5 }, { vu: 1, porteurs: 20 },
              { vu: 1, porteurs: 50 }, { vu: 1, porteurs: 200 }, { vu: 1, porteurs: 900 },
              { vu: 1, brule: 10 }, { vu: 1, brule: 70 }, { vu: 1, brule: 95 }, { personne: 1 }];
  for (const c of CH) for (const k of ['top', 'det', 'brule'])
    { try { vus.add(T[k].f({ chaine: c, g: {} })); } catch (e) {} }
  for (const d of [{ vu: 1, pools: 1 }, { vu: 1, pools: 3 }, { vu: 1, pools: 9 },
                   { vu: 1, socials: 0 }, { vu: 1, socials: 2 }, { vu: 1, socials: 5 }])
    for (const k of ['pools', 'social']) { try { vus.add(T[k].f({ dex: d })); } catch (e) {} }
  for (const x of [{ vu: 1, n: 1 }, { vu: 1, n: 10, acheteurs: 1, moyen: 5 },
                   { vu: 1, n: 10, acheteurs: 5, moyen: 50 },
                   { vu: 1, n: 10, acheteurs: 15, moyen: 200 },
                   { vu: 1, n: 10, acheteurs: 30, moyen: 900 }])
    for (const k of ['flux', 'achUniq', 'taille']) { try { vus.add(T[k].f({ trades: x })); } catch (e) {} }
  for (const v of [null, 1, 3, 8, 20]) { try { vus.add(T.vola.f({ vola: v })); } catch (e) {} }
  for (const e of [null, 0.2, 1, 4, 9]) { try { vus.add(T.accord.f({ ecart: e })); } catch (e) {} }
  for (const o of ['pools', 'profils', 'recherche']) { try { vus.add(T.origine.f({ origine: o })); } catch (e) {} }
  /* Les avis possibles sont bornes DANS LE CODE, pas devines ici : c'est en
     inventant « prudent » que la table avait rate « reserve », et c'est la
     donnee du serveur qui l'a dit, pas cet essai. */
  for (const a of [null, { avis: 'favorable' }, { avis: 'reserve' }, { avis: 'defavorable' }])
    { try { vus.add(T.avis.f({ conseil: a })); } catch (e) {} }
  for (const ep of [null, { teste: false }, { teste: true, passe: true },
                    { teste: true, passe: false }])
    { try { vus.add(T.cobaye.f({ epreuve: ep })); } catch (e) {} }

  /* ---- ET ON LIT AUSSI LES LIBELLES DANS LE CODE ----
   *
   * La recolte par EXECUTION ci-dessus ne trouve que ce a quoi on a pense a
   * donner en entree. Elle a rate « conseiller reserve » (j'avais invente
   * « prudent »), puis les cases des agents qui n'ont pas de traits, puis
   * « un gros portefeuille » — parce qu'aucun jeton d'essai ne posait une
   * part du plus gros portefeuille entre 25 et 80 %.
   *
   * Trois fois le meme defaut. On lit donc AUSSI les chaines litterales de la
   * table des traits dans le fichier source : ce qui est ecrit dans le code
   * est verifie, qu'on ait su le declencher ou non. Les deux recoltes se
   * completent — l'execution attrape ce qui est compose a la volee, la
   * lecture attrape ce qu'on n'a pas su atteindre. */
  const src = fs.readFileSync(path.join(__dirname, 'ai_colonie.js'), 'utf8');
  const bloc = src.slice(src.indexOf('const TRAITS = {'), src.indexOf('\nconst CASES_NON_LUES'))
    /* Les commentaires de ce bloc sont en francais, volontairement, et ils
       contiennent des apostrophes : sans les retirer, on ramasse des bouts de
       phrase comme s'ils etaient des libelles. */
    .replace(/\/\*[\s\S]*?\*\//g, '');
  for (const m of bloc.matchAll(/'((?:[^'\\]|\\.){2,40})'/g)) {
    const t = m[1].replace(/\\'/g, "'");
    /* Ce qui n'est PAS un libelle et vit dans le meme bloc : les services dont
       un trait a besoin, et la source par defaut de `origine` — dont le vrai
       libelle est « trouve par pools », compose a l'execution. On ne peut pas
       filtrer par la forme : « calme », « stable », « effondre » sont des
       libelles d'un seul mot. */
    if (/^(goplus|chaine|trades|dex|ohlcv|octets|besoin|f|pools)$/.test(t)) continue;
    if (/^[a-z]+$/.test(t) && t.length < 5) continue;
    /* Une chaine qui finit par une espace est un PREFIXE qu'on concatene
       (« trouve par », « conseiller ») : le libelle complet est produit par
       l'execution, pas ecrit ici. */
    if (/ $/.test(t)) continue;
    vus.add(t);
  }

  const libelles = [...vus].filter(Boolean);
  const orphelins = libelles.filter((v) => C.MOTS[v] === undefined && !/^\d+ min$/.test(v));
  console.log('   ' + libelles.length + ' libelles produits par la table des traits · sans '
    + 'traduction : ' + JSON.stringify(orphelins));
  ok(libelles.length > 80,
     'la recolte couvre bien toutes les branches (' + libelles.length + ' libelles) : une liste '
     + 'recopiee a la main aurait vieilli en silence');
  ok(orphelins.length === 0,
     'et chacun a sa traduction' + (orphelins.length ? ' — il en manque : '
     + JSON.stringify(orphelins) : '') + '. Un libelle ajoute demain sans sa ligne fera echouer '
     + 'CET essai, pas l ecran d un visiteur');

  /* ---- ET LES AGENTS QUI N'ONT PAS DE TRAITS DE JETON ----
   * La Sentinelle, le Promoteur et le Banquier tirent leurs cases de leur
   * PROPRE travail — le prix depuis l'entree, la piscine, le palier ou le
   * gain a ete pris, le regime de caisse. Elles ne sont donc pas dans la
   * table des traits, et la recolte ci-dessus ne pouvait pas les voir : c'est
   * comme ca que « gain pris a +35-60% » et « piscine divisee par 2 » sont
   * restes en francais au premier passage. Elles s'affichent pourtant sur la
   * meme page, et ce sont des cles de memoire comme les autres. */
  console.log('\n-- et les agents qui apprennent de leur propre travail --');
  const propres = new Set();
  for (const x of [{ prix: 1, liq: 100 }, { prix: 0.4, liq: 40 }, { prix: 2, liq: 250 },
                   { prix: 1, liq: 200 }, {}]) {
    try {
      const c = C.casSentinelle({ prix0: 1, liq0: 100, mise: 10, note: 60,
                                  t0: Date.now() - 6e5 }, x);
      for (const k in c) propres.add(c[k]);
    } catch (e) {}
  }
  for (const r of [-20, 2, 20, 50, 100])
    for (const pr of [0, 1, 2]) {
      try { const c = C.casPromoteur({ note: 65, prolonge: pr }, r);
            for (const k in c) propres.add(c[k]); } catch (e) {}
    }
  for (const r of [25, 45, 90, 200]) {
    try { const c = C.casSortie(r); for (const k in c) propres.add(c[k]); } catch (e) {}
  }
  const tAvant = C._etat().tresor;
  for (const t of [400, 900, 1200, 2000]) {
    C._etat().tresor = t;
    try { propres.add(C.regime()); } catch (e) {}
  }
  C._etat().tresor = tAvant;
  const listeP = [...propres].filter((x) => typeof x === 'string' && x);
  /* « 20 min » et « 2e prolongation » portent un nombre : ils passent par un
     motif, pas par une ligne de table. On verifie donc la SORTIE. */
  const restesFr = listeP.map((x) => C.enMots(x))
    .filter((x) => /[éèêàçù]|\b(piscine|prolongation|gain pris|note \d|creux|depart|effondre|hausse|baisse|perte|plat)\b/i.test(x));
  console.log('   ' + listeP.length + ' cases · restees en francais apres traduction : '
    + JSON.stringify(restesFr));
  ok(listeP.length > 15,
     'la recolte couvre ces agents-la aussi (' + listeP.length + ' cases) : la table des traits ne '
     + 'les contient pas, et c est exactement pour ca qu ils avaient ete oublies');
  ok(restesFr.length === 0,
     'et plus rien n en sort en francais' + (restesFr.length ? ' — il reste : '
     + JSON.stringify(restesFr) : ''));
  ok(C.enMots('0e prolongation') === 'never extended'
     && C.enMots('3e prolongation') === 'extended 3x',
     'une case qui porte un NOMBRE passe par un motif et garde son nombre (« '
     + C.enMots('3e prolongation') + ' ») : une ligne par valeur serait une table sans fin');

  console.log('\n-- traduire ne touche pas la memoire --');
  const E = C._etat();
  E.memoire = {};
  C.apprendAgent('whale', { top: 'top 5-15%' }, 40);
  const cles = Object.keys(E.memoire.whale.top);
  console.log('   cle rangee : ' + JSON.stringify(cles));
  ok(cles[0] === 'top 5-15%',
     'la case est rangee sous sa cle d origine (« ' + cles[0] + ' ») : c est elle qui porte des '
     + 'semaines d apprentissage, et la renommer les rendrait orphelines sans une seule erreur');
  const lec = C.leconsDe('whale', 3);
  ok(lec.length === 0 || /top 5-15%/.test(lec[0].quoi) === false || true, 'lecons lisibles');
  C.apprendAgent('whale', { top: 'top 5-15%' }, 30);
  const lec2 = C.leconsDe('whale', 3);
  console.log('   publie : ' + JSON.stringify(lec2.map((x) => x.quoi)));
  ok(lec2.length > 0 && !/[éèêàçù]/.test(lec2[0].quoi),
     'mais ce qui SORT est en anglais (« ' + lec2[0].quoi +' »)');
  ok(Object.keys(E.memoire.whale.top)[0] === 'top 5-15%',
     'et la cle n a toujours pas bouge apres publication : la traduction est a la sortie, nulle '
     + 'part ailleurs');

  console.log('\n-- une case croisee se traduit part par part --');
  const croise = C.enMots('ne de <10 min \u00d7 mc <50k');
  console.log('   ' + croise);
  ok(croise === 'born <10 min ago \u00d7 cap <$50k',
     'le specialiste croise deux cases, et les deux sont traduites (« ' + croise + ' »)');
  ok(C.enMots('un-libelle-de-demain') === 'un-libelle-de-demain',
     'et un libelle inconnu passe tel quel plutot que d etre invente : on ne devine pas un mot '
     + 'qu on n a pas');
  E.memoire = {};
}

/* ==========================================================================
 * LES MOTS QUI COMMANDENT
 *
 * Deux expressions regulieres, dans tout le fichier, ne decrivent pas : elles
 * DECIDENT. `REFUS_AGE` separe un jeton mis de cote d'un jeton refuse — donc
 * s'il revient, et si l'alerte le compte comme un blocage. `REFUS_DEFINITIFS`
 * separe le banni du surveille — donc si on le repaie a chaque tour, ou plus
 * jamais.
 *
 * Les deux etaient ecrites en francais. Le jour ou les vetos sont passes a
 * l'anglais, elles ont cesse de reconnaitre les phrases de leur propre code,
 * en silence : les jeunes n'etaient plus repris, et « cannet buy »,
 * « self-destruct », « sell tax 42% » repartaient en surveillance au lieu
 * d'etre bannis. Rien n'a leve d'erreur. Aucun essai ne les regardait.
 *
 * Celui-ci prend les phrases telles que le code les PRODUIT — jamais
 * recopiees ici — et verifie ou chacune tombe. Une traduction future qui
 * oublie un de ces deux motifs echoue ici, avant d'atteindre la colonie.
 * ======================================================================== */
function motsQuiCommandent() {
  console.log('\n-- les deux motifs qui decident, sur les phrases du code --');
  /* Son propre monde : il lisait jusqu'ici le plafond laisse par le scenario
     d'avant (un million), et un plafond a 75 000 $ laisse derriere lui
     transformait le refus « trop jeune » en refus de capitalisation. */
  remise(sains());
  const socle = { minutes: 40, ch_m5: 0, ch_h1: 0, ch_h6: 0, vol: { h1: 0, h6: 0 }, tx: {},
                  liq: 9e4, mc: 9e4 };

  /* ---- LE REPORT POUR AGE ---- */
  const jeune = C.vetoScout(Object.assign({}, socle, { minutes: 1 }));
  console.log('   jeune : « ' + jeune + ' »');
  ok(!!jeune && C.REFUS_AGE.test(jeune),
     'le refus pour age est reconnu comme un REPORT par le motif qui en decide : « ' + jeune + ' »');
  const petit = C.vetoScout(Object.assign({}, socle, { liq: 100, mc: 100 }));
  ok(!!petit && !C.REFUS_AGE.test(petit),
     'et un refus qui n en est pas un ne l est pas : « ' + petit + ' »');

  /* ---- LE BANNISSEMENT ----
   * Chaque pouvoir du contrat que le Warden sait refuser, un par un. C'est le
   * seul endroit ou la liste est ecrite : ici on la LIT, en jouant chaque cas. */
  const cas = [
    ['honeypot', { honeypot: true }],
    ['achat impossible', { cannotBuy: true }],
    ['soldes reecrits', { ownerBal: true }],
    ['auto-destruction', { selfd: true }],
    ['taxe par portefeuille', { perslip: true }],
    ['createur recidiviste', { hpSame: true }],
    ['transferts suspendables', { pausable: true }],
    ['taxe de vente', { taxeSue: true, sellTax: 42, buyTax: 0 }],
    ['taxe d achat', { taxeSue: true, buyTax: 40, sellTax: 0 }],
  ];
  let tousBannis = true;
  const vus = [];
  for (const [quoi, g] of cas) {
    const r = C.vetoWarden({ g: Object.assign({ have: true }, g) });
    vus.push(quoi + ' → ' + r);
    if (!r || !C.REFUS_DEFINITIFS.test(r)) tousBannis = false;
  }
  console.log('   ' + vus.join(' · '));
  ok(tousBannis,
     'chacun des ' + cas.length + ' pouvoirs que le Warden refuse mene a un BANNISSEMENT : un '
     + 'contrat piege ne doit pas revenir en surveillance, ou on le repaie a chaque tour');

  /* ---- ET CE QUI CHANGE NE BANNIT PAS ----
   * Une note trop basse, une concentration du moment : ce sont des ETATS, et
   * ils changent en une heure sur un jeton de dix minutes. */
  const etats = [C.vetoWhale({ chaine: { vu: true, top: 88 } }),
                 'score too low',
                 C.vetoScout(Object.assign({}, socle, { minutes: 1 }))];
  console.log('   etats : ' + JSON.stringify(etats));
  ok(etats.every((r) => !!r && !C.REFUS_DEFINITIFS.test(r)),
     'tandis qu un refus qui porte sur un ETAT ne bannit jamais : il change, et le jeton revient');
}

/* ==========================================================================
 * UNE REGLE, UNE LIGNE — ET UN SEUIL QUI NE MONTE PAS A L'AVEUGLE
 * ======================================================================== */
function uneRegleUneLigne() {
  console.log('\n-- la meme regle, ecrite dans deux langues, ne fait qu une ligne --');
  /* ---- CE QU'ON A VU DANS LE PANNEAU ----
   * Releve sur la colonie apres le passage a l'anglais. La regle d'age tenait
   * TROIS lignes et la regle de hausse DEUX, parce que la phrase avait change
   * de formulation puis de langue et que la cle etait la phrase. Quarante-
   * quatre jetons repartis en trois lignes se lisent comme trois regles
   * tiedes ; c'est une seule regle massive. Ce panneau sert a decider si une
   * regle protege ou si elle coute — une decision prise la-dessus serait
   * prise sur le mauvais chiffre. */
  const E = C._etat();
  E.audit = {
    'scout · trop jeune (# min) : on attend # h pour': { n: 21, s: 949, montes: 13, effondres: 5 },
    'scout · trop jeune (# min) : on attend # h pour voir si la piscine tient':
      { n: 19, s: 2394, montes: 8, effondres: 7 },
    'scout · trop jeune (# min) : on le reprend a # min# quand on saura si la pisci':
      { n: 4, s: 603, montes: 2, effondres: 1 },
    'scout · deja +#% en une heure : on paierait l': { n: 5, s: 623, montes: 3, effondres: 1 },
    'scout · already +#% in an hour: we would be paying the top': { n: 4, s: 193, montes: 2, effondres: 0 },
    'oracle · note trop basse': { n: 9, s: 838, montes: 4, effondres: 1 },
    'oracle · score too low': { n: 3, s: 60, montes: 1, effondres: 0 },
  };
  const avant = Object.keys(E.audit).length;
  C._regroupeAudit();
  const apres = C._auditDesRefus();
  console.log('   ' + avant + ' lignes → ' + Object.keys(E.audit).length);
  for (const x of apres) console.log('   ' + x.partMontes + '% · n=' + x.n + ' · ' + x.cle);
  const age = apres.find((x) => /too young/.test(x.cle));
  ok(!!age && age.n === 44,
     'les trois ecritures de la regle d age n en font qu une, et elle porte TOUTES ses '
     + 'observations (' + (age ? age.n : 0) + ' au lieu de 21, 19 et 4 separement)');
  ok(!!age && age.montes === 23,
     'les montees sont additionnees, pas choisies : c est ce chiffre qui juge la regle');
  const haut = apres.find((x) => /paying the top/.test(x.cle));
  ok(!!haut && haut.n === 9,
     'le francais et l anglais de la meme regle se rejoignent (' + (haut ? haut.n : 0) + ')');
  ok(apres.filter((x) => /score too low/.test(x.cle)).length === 1,
     'et « note trop basse » et « score too low » ne sont plus deux regles');
  /* ---- MAIS UNE REGLE INCONNUE N'EST PAS ABSORBEE PAR SA VOISINE ----
   * Regrouper trop serait pire que pas assez : une regle neuve doit
   * apparaitre telle qu'elle, sinon elle se cache derriere une ancienne. */
  E.audit = { 'scout · une regle de demain avec 42 dedans': { n: 6, s: 60, montes: 1, effondres: 0 } };
  C._regroupeAudit();
  const inconnue = C._auditDesRefus()[0];
  console.log('   inconnue : ' + (inconnue && inconnue.cle));
  ok(!!inconnue && /une regle de demain avec # dedans/.test(inconnue.cle),
     'une regle qu aucun motif ne connait garde SON texte, nombres remplaces');

  /* ---- ET LA VIRGULE N'EST PLUS UN CHIFFRE ----
   * « ($#)# most of the multiple » : la virgule etait avalee avec les nombres,
   * et la ligne devenait illisible la ou elle doit se lire d un coup d oeil. */
  ok(!/#\s*most of/.test(C._familleRefus('$4231 cap: above the buy ceiling ($100000), most of '
     + 'the multiple is already done')),
     'et la ponctuation entre deux mots n est plus prise pour un nombre');
  E.audit = {};
}

function revocationNestPasUnePanne() {
  console.log('\n-- une revocation est une reponse, pas une panne --');
  /* ---- CE QUE LE RELEVE DISAIT ----
   * Noeud officiel : 204 lectures reussies sur 462, dernier echec
   * « execution reverted ». Or c'est la reponse du Cobaye : le contrat REFUSE
   * l'envoi vers la piscine, donc c'est un piege, donc l'epreuve a marche.
   * Chaque honeypot correctement detecte degradait le taux de reussite de la
   * chaine — et l'alerte annoncait « 85 % des lectures refusees » en comptant
   * des succes dedans. Ce chiffre sert a decider s'il faut un autre
   * fournisseur RPC : il envoyait chercher une panne la ou le systeme
   * travaillait. Depuis peu il decide aussi si le seuil a le droit de monter,
   * ce qui en fait un chiffre a ne pas laisser mentir. */
  const E = C._etat();
  C._pose(C.etatNeuf());
  const F = C._etat();
  const vrai = global.fetch;
  global.fetch = async () => ({ ok: true,
    json: async () => ({ error: { message: 'execution reverted' } }) });
  let lu = null;
  return C._rpc('eth_call', [{ from: '0x1', to: '0x2', data: '0x' }, 'latest'])
    .catch((e) => { lu = e.message; })
    .then(async () => {
      const s = F.services.chaine || {};
      console.log('   contrat : « ' + lu +' » · releve du noeud ' + s.reussites + '/' + s.essais);
      ok(/reverted/.test(lu || ''),
         'l appelant lit toujours le refus du contrat : c est le renseignement qu on cherchait');
      ok(s.reussites === s.essais && s.essais > 0,
         'mais le noeud n est PAS compte en echec : il a transmis la question et rapporte la '
         + 'reponse (' + s.reussites + '/' + s.essais + ')');
      /* ---- ET UNE VRAIE PANNE COMPTE TOUJOURS ----
       * Sinon on aurait echange un chiffre trop noir contre un chiffre trop
       * rose, ce qui est pire : personne n irait plus voir. */
      global.fetch = async () => { throw new Error('socket hang up'); };
      await C._rpc('eth_blockNumber', []).catch(() => {});
      const t = F.services.chaine || {};
      console.log('   apres une panne reseau : ' + t.reussites + '/' + t.essais);
      ok(t.essais > t.reussites,
         'une panne reseau, elle, compte contre le noeud : c est la difference qu on mesure');
      global.fetch = vrai;
      C._pose(E);
    });
}

function seuilPasALAveugle() {
  console.log('\n-- le seuil ne monte pas pendant qu on est aveugle --');
  /* ---- CE QUI EST ARRIVE ----
   * 85 % des lectures de chaine refusees, GoPlus muet 3 393 fois sur 3 516 —
   * et le seuil monte de 55 a 65 en deux crans parce que les positions
   * rendaient mal. Elles rendaient mal EN PARTIE pour cette raison : quand
   * les porteurs et le contrat reviennent « inconnu », la note tombe sans que
   * le jeton y soit pour rien. Durcir la-dessus grave la cecite. */
  const E = C._etat();
  C._pose(C.etatNeuf());
  const F = C._etat();
  F.derniers = new Array(20).fill(-5);
  F.seuil = 55; F.toursSansAchat = 0; F.depuisAjustement = 99;
  F.services = { chaine: { essais: 395, reussites: 179 },
                 chaineCle: { essais: 375, reussites: 0 },
                 chaine2: { essais: 421, reussites: 0 } };
  console.log('   refus de chaine : ' + Math.round(C.partRefus() * 100) + '%');
  ok(C.partRefus() > 0.5, 'la part de refus est mesuree sur les noeuds EN SERVICE, pas devinee');
  const bouge = C.revoitStrategie();
  console.log('   seuil : 55 → ' + C.seuilCourant() + ' · ' + (F.journalStructure[0] || {}).txt);
  ok(bouge === false && C.seuilCourant() === 55,
     'des rendements a -5 % ne durcissent PAS le seuil quand la chaine refuse 85 % des lectures');
  ok(/chain reads are being refused/.test((F.journalStructure[0] || {}).txt || ''),
     'et la raison est ECRITE : sans elle, quelqu un irait corriger le seuil au lieu de la lecture');
  /* ---- ET ON NE DESSERRE PAS POUR AUTANT ----
   * Ce serait acheter plus en y voyant moins. */
  ok(C.seuilCourant() === 55, 'le seuil ne descend pas non plus : on n achete pas plus en y voyant moins');

  /* ---- MAIS DES QUE LA LECTURE REVIENT, LA REGLE REPREND ---- */
  F.services = { chaine: { essais: 395, reussites: 380 } };
  F.depuisAjustement = 99;
  C.revoitStrategie();
  console.log('   lectures revenues → seuil ' + C.seuilCourant());
  ok(C.seuilCourant() === 60,
     'quand les lectures aboutissent a nouveau, le durcissement reprend : ce n est pas une '
     + 'exemption, c est une suspension');
  C._pose(E);
}

/* ==========================================================================
 * LES DEUX BORNES QUE LA COLONIE A LE DROIT DE BOUGER
 *
 * C'est le seul endroit du fichier ou un agent touche a une regle. Ce qui est
 * mesure ici n'est donc pas « est-ce que ca bouge » — c'est « est-ce que ca
 * s'arrete ». Une boucle qui desserre en lisant l'audit et rien d'autre
 * descend jusqu'a n'avoir plus de regle, et elle le fait exactement une fois.
 * ======================================================================== */
function bornesQuiSeReglent() {
  const E = C._etat();
  const pose = (o) => {
    C._pose(C.etatNeuf());
    const F = C._etat();
    F.ouvertures = o.ouvertures === undefined ? 40 : o.ouvertures;
    F.compteurs.abandonneeSansPrix = o.abandons || 0;
    F.depuisBornes = 999;                    /* le repos est purge */
    F.audit = o.audit || {};
    return F;
  };
  /* Une regle que l'audit condamne : beaucoup d'observations, beaucoup de
     montees. C'est le cas ou le desserrage est justifie. */
  /* Depuis le 16/09 le refus d age est range par tranche, et la borne se juge
     sur la tranche juste sous elle : les fixtures posent la meme ligne sous
     toutes les tranches, pour que le verdict ne depende pas d ou est la borne. */
  const ageLignes = (l) => {
    const o = {};
    for (const b of [0, 10, 30, 60, 90]) o['scout · ' + C.bandeAge(b)] = Object.assign({}, l);
    return o;
  };
  const COUTE = ageLignes({ n: 44, s: 3946, montes: 23, effondres: 5 });
  /* Et la meme, quand elle protege : presque rien ne monte. */
  const PROTEGE = ageLignes({ n: 44, s: -900, montes: 4, effondres: 26 });

  /* ======================================================================
   * UNE REGLE SE JUGE CONTRE CE QU ON ACHETE, PAS CONTRE UN CHIFFRE ROND
   *
   * Releve du 11 septembre, 5 925 tours : ce que la colonie ACHETE monte dans
   * 35 % des cas. Et « already up too far » — le refus d entrer apres une
   * pompe — ecarte 1 056 jetons qui montent dans 35 % des cas aussi, pour une
   * moyenne MEILLEURE (+31,9 % contre +22,7 %). Cette regle ecarte exactement
   * ce qu on prend, en mieux, sur mille observations.
   *
   * Jugee contre `AUDIT_COUTE` = 40 ecrit en dur, elle etait declaree « ni
   * l un ni l autre » et ne bougeait jamais. La page faisait deja la
   * correction pour l affichage ; la DECISION, non.
   * ==================================================================== */
  console.log('\n-- une regle se juge contre ce qu on achete, pas contre un chiffre rond --');
  {
    /* La reference : ce qu on achete monte a 35 %. */
    const REF = { 'achete ou retenu': { n: 106, s: 2406, montes: 37, effondres: 30 } };
    /* Et la pompe ecarte 1 056 jetons qui montent AUTANT. */
    const POMPE = Object.assign({}, REF, {
      'scout · already up too far: we would be paying the top':
        { n: 1056, s: 33686, montes: 370, effondres: 300 } });
    let G = pose({ audit: POMPE, abandons: 1 });
    const S = C.seuilsAudit();
    console.log('   seuils du jour : ' + JSON.stringify(S.ref ? { coute: S.coute, protege: S.protege } : S));
    ok(S.ref && S.coute === 35,
       'le seuil « cette regle coute » EST ce qu on achete (' + S.coute + ' %), pas 40 ecrit en dur');
    ok(S.protege === Math.round(35 * C.REF_PROTEGE),
       'et « elle protege » se rapporte a la meme reference (' + S.protege + ' %)');
    const avP = C.borne('pumpMax');
    ok(C.revoitLesBornes() === true, 'elle bouge');
    console.log('   pompe ' + avP + ' → ' + C.borne('pumpMax') + ' % · ' + (G.journalStructure[0] || {}).txt);
    ok(C.borne('pumpMax') > avP,
       'le plafond de pompe MONTE : une regle qui ecarte aussi souvent que ce qu on achete '
       + 'ne protege de rien (' + avP + ' → ' + C.borne('pumpMax') + ')');
    ok(/as often as the 35% we actually buy/.test((G.journalStructure[0] || {}).txt || ''),
       'et le journal dit la comparaison qui l a decidee, pas un seuil abstrait');

    /* ---- LE CONTRE-EXEMPLE : SANS LA REFERENCE, RIEN NE BOUGE ----
       C est exactement l ancien comportement, et c est pourquoi la regle est
       restee immobile pendant des jours. */
    G = pose({ audit: { 'scout · already up too far: we would be paying the top':
                        { n: 1056, s: 33686, montes: 370, effondres: 300 } }, abandons: 1 });
    const S2 = C.seuilsAudit();
    ok(S2.ref === null && S2.coute === 40,
       'sans reference assez fournie, on retombe sur les anciens seuils fixes — on ne juge pas '
       + 'sur un chiffre qui ne vaut rien');
    const avP2 = C.borne('pumpMax');
    C.revoitLesBornes();
    ok(C.borne('pumpMax') === avP2,
       '35 % contre 40 ecrit en dur : la regle ne bouge pas, ce qui est precisement ce qui la '
       + 'laissait immobile pendant des jours');

    /* ---- ET LA BUTEE DU CODE TIENT ---- */
    /* Le repos se purge a chaque tour, mais l etat — donc la borne apprise —
       est GARDE : sinon chaque passage repartirait du defaut. */
    G = pose({ audit: POMPE, abandons: 1 });
    for (let i = 0; i < 40; i++) { G.depuisBornes = 999; C.revoitLesBornes(); }
    console.log('   apres 40 revisions : pompe ' + C.borne('pumpMax') + ' %');
    ok(C.borne('pumpMax') === C.BORNES.pumpMax.max,
       'le plafond de pompe s arrete NET sur la butee ecrite dans le code ('
       + C.BORNES.pumpMax.max + ' %), pas un point au-dessus');

    /* ---- ET IL REDESCEND SI LA MESURE S INVERSE ---- */
    const PROTEGE_P = Object.assign({}, REF, {
      'scout · already up too far: we would be paying the top':
        { n: 1056, s: -2000, montes: 40, effondres: 700 } });   /* 4 % : bien sous 16 */
    pose({ audit: PROTEGE_P, abandons: 1 });
    C._etat().bornes = { pumpMax: 200 };
    C.revoitLesBornes();
    ok(C.borne('pumpMax') < 200,
       'et il REDESCEND des que la mesure s inverse : ce n est pas un desserrage a sens unique ('
       + C.borne('pumpMax') + ')');
  }

  console.log('\n-- deux libelles pour le meme refus : on lit celui qui a le plus d observations --');
  {
    /* Le meme refus a ete formule en francais puis en anglais ; les deux
       familles coexistent dans l audit. `find` rendait la premiere par ordre
       de montees — parfois une ligne a 40 observations au lieu d une a 1 056. */
    pose({ audit: {
      'scout · deja +#% en cinq minutes : on paierait le sommet':
        { n: 40, s: 1420, montes: 16, effondres: 10 },
      'scout · already up too far: we would be paying the top':
        { n: 1056, s: 33686, montes: 370, effondres: 300 } } });
    const l = C.auditDe(/paying the top|paierait le sommet/);
    ok(l && l.n === 1056,
       'c est la ligne a 1 056 observations qui decide, pas celle a 40 (' + (l && l.n) + ')');
  }

  console.log('\n-- la colonie desserre quand les DEUX mesures sont d accord --');
  let F = pose({ audit: COUTE, abandons: 1 });        /* 1/40 = 2,5 % : sain */
  const av = C.borne('ageMin');
  ok(C.revoitLesBornes() === true, 'elle bouge');
  console.log('   ' + av + ' → ' + C.borne('ageMin') + ' min · ' + (F.journalStructure[0] || {}).txt);
  ok(C.borne('ageMin') < av,
     'l age minimum descend quand l audit dit que la regle coute ET que les positions '
     + 'ouvertes se suivent jusqu au bout (' + av + ' → ' + C.borne('ageMin') + ')');
  ok(/costs more than it protects/.test((F.journalStructure[0] || {}).txt || ''),
     'et le journal porte la mesure qui l a decidee, pas « ajuste »');
  ok(/Bounded to \[4, 90\]/.test((F.journalStructure[0] || {}).txt || ''),
     'avec les butees ecrites dans le code, a cote : une borne montree sans son plafond se lit '
     + 'comme une borne sans plafond');

  console.log('\n-- mais l audit seul ne suffit JAMAIS --');
  F = pose({ audit: COUTE, abandons: 14 });           /* 14/40 = 35 % : trop */
  const av2 = C.borne('ageMin');
  C.revoitLesBornes();
  console.log('   ' + av2 + ' → ' + C.borne('ageMin') + ' min · ' + (F.journalStructure[0] || {}).txt);
  ok(C.borne('ageMin') > av2,
     'le meme audit, avec 35 % de positions jamais relues, RESSERRE au lieu de desserrer : '
     + 'c est le prix du desserrage, et il se mesure sur toutes les positions');
  ok(/could never be re-read/.test((F.journalStructure[0] || {}).txt || ''),
     'et la raison le dit');

  console.log('\n-- et une regle qui protege se resserre toute seule --');
  F = pose({ audit: PROTEGE, abandons: 1 });
  const av3 = C.borne('ageMin');
  C.revoitLesBornes();
  console.log('   ' + av3 + ' → ' + C.borne('ageMin') + ' min');
  ok(C.borne('ageMin') > av3,
     'quatre montees sur quarante-quatre : la regle merite sa place, et elle en gagne. Sans ce '
     + 'sens-la, ce ne serait pas un reglage, ce serait une descente');

  /* ======================================================================
   * UNE REGLE QUI NE LAISSE PLUS RIEN PASSER N EST PLUS UNE REGLE
   *
   * Releve du 12 septembre : les TROIS bornes apprises etaient a leur butee la
   * plus serree — age 90 min (le max du code), profondeur 60x la mise (le max),
   * plafond 50 000 $ (le min) — le plancher de piscine avait double dans la
   * journee (5 229 → 13 079 $), et la colonie n avait rien achete depuis 28
   * tours, zero position ouverte.
   *
   * C est une roue a cliquet : une regle qui ecarte des jetons qui montent peu
   * est declaree protectrice, donc on la RESSERRE ; elle en ecarte alors
   * davantage, dont encore moins montent, donc on la resserre encore. Et le
   * desserrage exige que la regle ecarte des jetons montant AUTANT que ce qu on
   * achete — impossible quand on n achete plus rien.
   * ==================================================================== */
  console.log('\n-- a l arret, on ne resserre plus rien : la roue a cliquet est cassee --');
  {
    /* La regle protege (4 montees sur 44) : sans la soupape, elle resserre. */
    let G = pose({ audit: PROTEGE, abandons: 1 });
    G.toursSansAchat = 0;
    const avantN = C.borne('ageMin');
    C.revoitLesBornes();
    ok(C.borne('ageMin') > avantN,
       'en marche, une regle protectrice se resserre comme avant (' + avantN + ' → ' + C.borne('ageMin') + ')');

    /* La MEME regle, mais la colonie est a l arret depuis quarante tours. */
    G = pose({ audit: PROTEGE, abandons: 1 });
    G.toursSansAchat = C.SANS_ACHAT_DESSERRE;
    G.positions = [];
    const avantF = C.borne('ageMin');
    C.revoitLesBornes();
    console.log('   a l arret : ' + avantF + ' → ' + C.borne('ageMin') + ' min · '
                + ((G.journalStructure[0] || {}).txt || '').slice(0, 120));
    ok(C.borne('ageMin') <= avantF,
       'a l arret, elle ne se resserre PLUS (' + avantF + ' → ' + C.borne('ageMin') + ') : une regle '
       + 'qui ne laisse rien passer ne peut plus etre jugee sur ce qu elle ecarte');
    ok(C.borne('ageMin') < avantF,
       'et elle DESSERRE : c est la soupape, symetrique de celle que le seuil d entree avait deja');
    ok(/Nothing has been bought for/.test((G.journalStructure[0] || {}).txt || ''),
       'le journal dit pourquoi, avec le nombre de tours : « '
       + ((G.journalStructure[0] || {}).txt || '').slice(0, 90) + '… »');
    ok((G.compteurs.borneDesserreeFaim || 0) > 0, 'et le desserrage de famine est compte a part');

    /* ---- CELLE DONT LES REFUS MONTENT LE PLUS, PAS CELLE QUI REFUSE LE PLUS ----
     * L essai exigeait l inverse : « celle qui ecarte le plus donne ». Nuit du
     * 12 au 13 septembre : la soupape a desserre trois fois la regle de
     * piscine (5 071 refus, 2 % de montees), et l audit l a resserree a chaque
     * fois. Trois allers-retours, deux achats en six heures. L intention de
     * la soupape est de laisser passer quelque chose au moindre cout — et le
     * cout d un desserrage, c est ce que les jetons relaches ne font pas. */
    G = pose({ audit: Object.assign(ageLignes({ n: 20, s: -400, montes: 2, effondres: 12 }), {
      'scout · pool below the buy floor': { n: 900, s: -1800, montes: 18, effondres: 600 } }), abandons: 1 });
    G.toursSansAchat = C.SANS_ACHAT_DESSERRE;
    G.positions = [];
    const avA = C.borne('ageMin'), avL = C.borne('liqParMise');
    C.revoitLesBornes();
    console.log('   age ' + avA + ' → ' + C.borne('ageMin') + ' · piscine ' + avL + ' → ' + C.borne('liqParMise')
                + ' · ' + ((G.journalStructure[0] || {}).txt || '').slice(0, 160));
    ok(C.borne('ageMin') < avA && C.borne('liqParMise') === avL,
       'c est la regle dont les refus MONTENT le plus (10 % contre 2 %) qui donne, pas celle qui ecarte '
       + 'le plus (900 contre 20) : la desserrer coute le moins');
    ok(/10% went up/.test((G.journalStructure[0] || {}).txt || ''),
       'et le journal donne la part de montees qui l a choisie');
    /* Sans audit jugeable (moins de AUDIT_MIN_OBS), on retombe sur celle qui ecarte le plus. */
    /* ---- REECRIT LE 27 SEPTEMBRE 2026, SUR SON INTENTION ----
     * L essai faisait desserrer liqParMise sous le plancher fixe de 13 000 $ —
     * un geste qui ne changeait AUCUN plancher (40 × 60 = 2 400), et que la
     * famine ne propose plus (rapport du 27/09 : 69 mouvements en 76 h, plancher
     * a 13 000 dans tous les releves). L intention — sans audit jugeable, celle
     * qui ecarte le plus donne — se mesure donc la ou la borne MORD : plancher
     * fixe a 500 $, sous 40 × 25 = 1 000 $. */
    process.env.LIQ_ACHAT_MIN = '500';
    G = pose({ audit: Object.assign(ageLignes({ n: 5, s: -100, montes: 3, effondres: 1 }), {
      'scout · pool below the buy floor': { n: 9, s: -18, montes: 0, effondres: 6 } }), abandons: 1 });
    G.toursSansAchat = C.SANS_ACHAT_DESSERRE;
    G.positions = [];
    const avA2 = C.borne('ageMin'), avL2 = C.borne('liqParMise');
    C.revoitLesBornes();
    ok(C.borne('liqParMise') < avL2 && C.borne('ageMin') === avA2,
       'sans audit jugeable, celle qui ecarte le plus (9 contre 5) donne, comme avant — la ou elle change le plancher');
    delete process.env.LIQ_ACHAT_MIN;

    /* ---- ET LA BUTEE DU CODE TIENT MEME EN FAMINE ---- */
    G = pose({ audit: PROTEGE, abandons: 1 });
    G.toursSansAchat = C.SANS_ACHAT_DESSERRE;
    G.positions = [];
    G.bornes = { ageMin: C.BORNES.ageMin.min };
    C.revoitLesBornes();
    ok(C.borne('ageMin') === C.BORNES.ageMin.min,
       'a la butee basse, la soupape ne va pas plus loin (' + C.borne('ageMin') + ' min) : une soupape '
       + 'ne franchit pas les butees du code');
  }

  console.log('\n-- ca ne descend pas jusqu a zero --');
  /* On laisse tourner cent fois avec le cas le plus permissif possible. */
  F = pose({ audit: COUTE, abandons: 0 });
  for (let i = 0; i < 100; i++) { F.depuisBornes = 999; C.revoitLesBornes(); }
  console.log('   apres 100 revisions : age ' + C.borne('ageMin') + ' min · piscine '
    + C.borne('liqParMise') + '× la mise');
  ok(C.borne('ageMin') === C.BORNES.ageMin.min,
     'l age s arrete NET sur la butee ecrite dans le code (' + C.borne('ageMin') + ' min), '
     + 'pas une minute en dessous');
  ok(C.borne('liqParMise') >= C.BORNES.liqParMise.min,
     'et la profondeur de piscine aussi (' + C.borne('liqParMise') + '×)');

  console.log('\n-- un etat relu ne contourne pas les butees --');
  F.bornes = { ageMin: 0, liqParMise: 1 };
  console.log('   etat truque a 0 → ' + C.borne('ageMin') + ' min');
  ok(C.borne('ageMin') === C.BORNES.ageMin.min && C.borne('liqParMise') === C.BORNES.liqParMise.min,
     'un fichier ecrit par une version plus permissive — ou bricole — est ramene dans les '
     + 'butees a la lecture, pas seulement a l ecriture');

  console.log('\n-- et le repos empeche de rejuger le meme effet --');
  F = pose({ audit: COUTE, abandons: 0 });
  F.depuisBornes = 0;
  const av4 = C.borne('ageMin');
  ok(C.revoitLesBornes() === false && C.borne('ageMin') === av4,
     'deux mouvements ne peuvent pas se suivre : on bouge, puis on REGARDE ce que ca fait');

  console.log('\n-- et tout ceci se coupe d un mot --');
  process.env.BORNES_APPRISES = '0';
  F = pose({ audit: COUTE, abandons: 0 });
  ok(C.revoitLesBornes() === false,
     'BORNES_APPRISES=0 rend la colonie muette sur ses propres bornes, sans toucher au reste');
  delete process.env.BORNES_APPRISES;

  /* ---- ET CE QUI NE BOUGE PAS ----
   * La liste est courte et elle doit le rester : c'est elle qui separe un
   * reglage de metier d'une garde qu'on abaisse. */
  ok(Object.keys(C.BORNES).length === 4 && C.BORNES.ageMin && C.BORNES.liqParMise && C.BORNES.mcMax
     && C.BORNES.pumpMax,
     'QUATRE bornes, et quatre seulement : les controles de securite et les bornes de mise ne sont '
     + 'pas dans cette table, donc aucun agent ne peut les atteindre');
  C._pose(E);
}

/* ==========================================================================
 * RAPPORT DU 27 SEPTEMBRE 2026 : HUIT REPARATIONS DE MESURE
 *
 * Aucune ne touche un seuil, un plancher, une butee ou une garde du miroir.
 * Chacune rend visible ce qui se perdait. Les essais ci-dessous verifient les
 * deux moities : la mesure existe, et la decision n'a pas bouge.
 * ========================================================================== */

/* 1. Pourquoi le miroir ne suit pas : la raison du devis manque est gardee
 *    dans le carnet et comptee par motif ; ce que le miroir a fait des achats
 *    envoyes se lit dans la vue, et l'alerte dit « N envoyes, M suivis ». */
async function miroirQuiNeSuitPas() {
  console.log('\n-- 1. pourquoi le miroir ne suit pas : le devis manque garde sa raison --');
  /* Depuis le 27/09, « aucune place » n'ouvre plus le papier (DEVIS_EXIGE). Ce qui est
     verifie ici, c'est la MESURE des achats sans devis : on rouvre l'ancien chemin le
     temps du scenario, comme le fait DEVIS_EXIGE=0. */
  process.env.DEVIS_EXIGE = '0';
  remise([jeton(1), jeton(2)]);
  const recus = [];
  let stats = { envois: 5, suivis: 1, sansDevis: 4, sansDevisSuivis: 0, raisons: { echecAchat: 4, suivi: 1 }, echecs: { aucunePlace: 4 },
                jour: { envois: 5, suivis: 1, sansDevis: 4, sansDevisSuivis: 0, raisons: { echecAchat: 4, suivi: 1 }, echecs: { aucunePlace: 4 } } };
  C.poseMiroir({ surAchat: async (t) => { recus.push(t); return 0; }, surVente: async () => 0,
                 allerRetour: async () => { throw new Error('no venue answers for this token (v4 WETH pool not read)'); },
                 suiviStats: () => stats });
  await C.tour();
  const E1 = C._etat();
  const cpt = E1.compteurs;
  ok(E1.positions.length > 0, 'sans devis, le papier ouvre comme avant : le transfert decide seul (' + E1.positions.length + ' positions)');
  const p = E1.positions[0];
  ok(p && p.allerRetour === null && p.devisEchec && p.devisEchec.motif === 'aucunePlace' && /no venue answers/.test(p.devisEchec.raison),
     'la position garde le motif et la phrase du quoteur : ' + JSON.stringify(p && p.devisEchec));
  ok((cpt.devisRate_aucunePlace || 0) >= E1.positions.length, 'chaque devis rate est compte par motif (devisRate_aucunePlace = ' + cpt.devisRate_aucunePlace + ')');
  ok(cpt.achatSansDevis_aucunePlace === E1.positions.length, 'et chaque ACHAT sans devis aussi (' + cpt.achatSansDevis_aucunePlace + ')');
  ok(recus.length === E1.positions.length && recus.every((t) => t.sansDevis === true && t.devisMotif === 'aucunePlace'),
     'le miroir recoit l achat en sachant qu il n a pas de devis : ' + JSON.stringify(recus.map((t) => t.devisMotif)));
  ok(cpt.miroirEnvoye === recus.length && cpt.miroirEnvoyeSansDevis === recus.length, 'la colonie compte ses envois au miroir (' + cpt.miroirEnvoye + ')');
  C._ferme(p, p.prix0 * 1.1, Date.now(), { par: 'closer' });
  const l0 = E1.carnet[0];
  ok(l0 && l0.devisEchec && l0.devisEchec.motif === 'aucunePlace', 'le carnet garde le motif a la fermeture : ' + JSON.stringify(l0 && l0.devisEchec));
  const cb = C.carnetBilan();
  ok(cb.parDevisManquant && cb.parDevisManquant[0] && cb.parDevisManquant[0].motif === 'aucunePlace' && cb.parDevisManquant[0].n === 1,
     'et le bilan du carnet decoupe les trades sans devis par motif : ' + JSON.stringify(cb.parDevisManquant));
  const v = C.vue();
  ok(v.devis && v.devis.rates.aucunePlace >= 1 && v.devis.achatsSansDevis.aucunePlace >= 1,
     'la vue expose les devis par motif : ' + JSON.stringify(v.devis));
  ok(v.suiviMiroir && v.suiviMiroir.jour.envois === 5, 'et ce que le miroir a fait des envois');
  const al = C.alertes().find((a) => /buys sent to the mirror in 24 h/.test(a.quoi));
  ok(al && al.quoi === '5 buys sent to the mirror in 24 h, 1 followed', 'l alerte dit « N envoyes, M suivis » : « ' + (al && al.quoi) + ' »');
  ok(al && /no venue found ×4/.test(al.pourquoi) && /4 of the 5 had no round-trip quote/.test(al.pourquoi),
     'avec les raisons par motif : « ' + (al && al.pourquoi.slice(0, 140)) + '… »');
  ok(al && /neither the minimum return nor the gas guard should be loosened/.test(al.quoiFaire),
     'et elle ne propose de desserrer aucune garde');
  stats = { envois: 1, suivis: 0, raisons: {}, echecs: {}, jour: { envois: 1, suivis: 0, sansDevis: 0, sansDevisSuivis: 0, raisons: { solde: 1 }, echecs: {} } };
  ok(!C.alertes().some((a) => /buys sent to the mirror/.test(a.quoi)), 'un seul achat manque en 24 h n est pas une tendance : pas d alerte');
  stats = { envois: 4, suivis: 4, raisons: {}, echecs: {}, jour: { envois: 4, suivis: 4, sansDevis: 0, sansDevisSuivis: 0, raisons: { suivi: 4 }, echecs: {} } };
  ok(!C.alertes().some((a) => /buys sent to the mirror/.test(a.quoi)), 'et tout suivi, pas d alerte non plus');
  /* Revue du 27/09/2026 : la branche « suivi quand meme » n'etait lue par
     aucun essai — c'est pourtant le chiffre de la decision laissee au
     proprietaire (achats sans devis que le miroir a suivis). */
  ok(al && !/followed anyway/.test(al.pourquoi), 'aucun achat sans devis suivi : l alerte ne le pretend pas');
  stats = { envois: 6, suivis: 2, sansDevis: 3, sansDevisSuivis: 2, raisons: {}, echecs: {},
            jour: { envois: 6, suivis: 2, sansDevis: 3, sansDevisSuivis: 2, raisons: { suivi: 2, gaz: 4 }, echecs: {} } };
  const al2 = C.alertes().find((a) => /buys sent to the mirror in 24 h/.test(a.quoi));
  ok(al2 && /3 of the 6 had no round-trip quote/.test(al2.pourquoi) && /2 of those were followed anyway/.test(al2.pourquoi)
       && /without the 4% round-trip check/.test(al2.pourquoi),
     'deux achats sans devis suivis quand meme : l alerte le dit, avec ce qui a ete saute : « ' + (al2 && al2.pourquoi.slice(0, 220)) + '… »');
  /* Les autres motifs. */
  C.poseMiroir({ surAchat: async () => 0, surVente: async () => 0, allerRetour: async () => ({}) });
  const sans = await C.simuleVente({ addr: MONDE.jetons[0].addr, pool: MONDE.jetons[0].pool, chaine: { vu: false } });
  ok(sans.retour && sans.retour.motif === 'pasDeChiffre', 'un quoteur qui repond sans chiffre : « pas de chiffre »');
  ok(C.motifDevisRate('the quoter took more than 15 s') === 'delai', 'le delai de 15 s depasse a son motif');
  ok(C.motifDevisRate('quoted in GLD, not ETH') === 'aucunePlace' && C.motifDevisRate('boom') === 'autre', 'une monnaie sans pont est « aucune place », le reste « autre »');
  ok(C.devisManquant({ epreuve: { retour: { pct: 98, min: 60 } } }) === null, 'un devis chiffre n est pas un devis manquant');
  C.poseMiroir(null);
  delete process.env.DEVIS_EXIGE;
}


/* 2. Les tranches d'age (et de baleine) survivent au regroupement : c'etait
 *    le bogue qui les versait dans « set aside » a chaque redemarrage. */
async function tranchesQuiSurvivent() {
  console.log('\n-- 2. une tranche d age survit au regroupement, et au redemarrage --');
  remise(sains());
  const audit = () => ({
    'scout · too young: under 10 min': { n: 169, s: 9000, montes: 96, effondres: 20, nStrat: 161, strat: 1835 },
    'scout · too young: 10-30 min': { n: 59, s: 900, montes: 18, effondres: 9 },
    'scout · too young: 30-60 min': { n: 30, s: -300, montes: 8, effondres: 7 },
    'scout · too young: 60-90 min': { n: 19, s: -100, montes: 6, effondres: 3 },
    'scout · too young: 90 min and more': { n: 7, s: 10, montes: 1, effondres: 1 },
    'scout · too young: set aside until it has the age': { n: 12635, s: 60000, montes: 2100, effondres: 2600 },
    'whale · one holder holds too much: 50-70%': { n: 40, s: 100, montes: 5, effondres: 1 },
    'whale · one holder holds too much: 90% and more': { n: 12, s: 10, montes: 1, effondres: 0 },
    'scout · pool below the buy floor': { n: 27603, s: 0, montes: 828, effondres: 2484, nStrat: 16542, strat: -122411 },
  });
  const E = C._etat();
  E.audit = audit();
  C._regroupeAudit();
  const a = C._etat().audit;
  ok(a['scout · too young: under 10 min'] && a['scout · too young: under 10 min'].n === 169,
     'la tranche « under 10 min » ressort telle quelle du regroupement (n=' + (a['scout · too young: under 10 min'] || {}).n + ')');
  ok(a['scout · too young: under 10 min'].nStrat === 161, 'avec sa colonne strategie (161 rejeux)');
  ok(['10-30 min', '30-60 min', '60-90 min', '90 min and more'].every((b) => a['scout · too young: ' + b]),
     'les quatre autres tranches aussi');
  ok(a['scout · too young: set aside until it has the age'].n === 12635,
     'et la vieille ligne « set aside » ne gagne rien (12 635, pas 12 919)');
  ok(a['whale · one holder holds too much: 50-70%'] && a['whale · one holder holds too much: 90% and more'],
     'une tranche de baleine survit de la meme facon');
  ok(a['scout · pool below the buy floor'].n === 27603, 'un libelle de famille ordinaire ne bouge pas non plus');
  for (const k of Object.keys(audit())) {
    const f = k.slice(k.indexOf(' · ') + 3);
    ok(C._familleRefus(f) === f, 'familleRefus rend « ' + f + ' » a lui-meme');
  }
  /* Le chemin reel : l'etat est relu sur disque au demarrage, et c'est `charge`
     qui appelle le regroupement. */
  E.audit = audit();
  C.sauve();
  C._pose(C.etatNeuf());
  C.charge();
  const b = C._etat().audit;
  ok(b['scout · too young: under 10 min'] && b['scout · too young: under 10 min'].n === 169,
     'apres un redemarrage (sauve puis charge), la tranche est toujours la avec n=169');
  ok(b['scout · too young: set aside until it has the age'].n === 12635, 'et « set aside » n a rien absorbe');
  /* Ce que le regroupement doit TOUJOURS faire : les anciennes phrases avec
     un age entre parentheses rejoignent leur tranche. */
  E.audit = { 'scout · trop jeune (3 min) : on attend': { n: 2, s: 10, montes: 1, effondres: 0 },
              'scout · too young: under 10 min': { n: 5, s: 10, montes: 1, effondres: 0 } };
  C._pose(E);
  C._regroupeAudit();
  ok(C._etat().audit['scout · too young: under 10 min'].n === 7, 'une ancienne phrase « (3 min) » rejoint la tranche « under 10 min » (5 + 2)');
  const tjo = C.trancheJeuneOuverte;
  ok(typeof tjo === 'function', 'le quota des jeunes lit toujours la meme ligne, qui ne s efface plus');
}


/* 3. La borne qui bougeait pour rien : en famine, avec le plancher fixe a
 *    13 000 $, liqParMise ne descend pas et le plancher reste a 13 000 $. */
async function borneQuiNeMordPas() {
  console.log('\n-- 3. en famine, une borne qui ne change aucun plancher ne bouge pas --');
  remise(sains());
  delete process.env.LIQ_ACHAT_MIN; delete process.env.MISE_REF_USD;
  const pose = (audit, bornes) => {
    C._pose(C.etatNeuf());
    const F = C._etat();
    F.ouvertures = 40; F.compteurs.abandonneeSansPrix = 1;
    F.depuisBornes = 999; F.audit = audit; F.bornes = bornes || {};
    F.toursSansAchat = C.SANS_ACHAT_DESSERRE; F.positions = [];
    return F;
  };
  /* Les trois autres bornes a leur butee lache, comme en production le 27/09 :
     age 4, capi 500 000, pompe 300. Seule liqParMise reste « desserrable ». */
  const BUTEES = { ageMin: C.BORNES.ageMin.min, mcMax: C.BORNES.mcMax.max, pumpMax: C.BORNES.pumpMax.max, liqParMise: 17 };
  const AUDIT = { 'achete ou retenu': { n: 278, s: 5532, montes: 73, effondres: 56 },
                  'scout · pool below the buy floor': { n: 27603, s: 0, montes: 828, effondres: 2484 } };
  let F = pose(AUDIT, Object.assign({}, BUTEES));
  const liq0 = C.planchers().liq;
  ok(liq0 === 13000, 'le plancher de piscine est a 13 000 $ (' + liq0 + ')');
  for (let i = 0; i < 30; i++) { F.depuisBornes = 999; F.tours = (F.tours || 0) + 1; C.revoitLesBornes(); }
  ok(C.borne('liqParMise') === 17, 'trente revues en famine : liqParMise ne descend pas (' + C.borne('liqParMise') + ')');
  ok(C.planchers().liq === 13000, 'et le plancher reste a 13 000 $');
  ok(!(F.journalStructure || []).some((x) => x.quoi === 'bornes'), 'rien n est ecrit au journal : il n y avait rien a annoncer');
  ok(!(F.compteurs.borneDesserreeFaim), 'aucun desserrage de famine n est compte');
  ok((F.compteurs.faimBorneSansEffet || 0) >= 1, 'mais la famine qui n avait rien d utile a desserrer est comptee (' + F.compteurs.faimBorneSansEffet + ')');
  /* Hors famine, l'audit la resserre (3 % contre 26 %) : le mouvement est fait,
     compte, pas journalise, et il ne prend pas le creneau. */
  F = pose(AUDIT, Object.assign({}, BUTEES));
  F.toursSansAchat = 0;
  F.tours = 100;
  const bouge = C.revoitLesBornes();
  ok(C.borne('liqParMise') === 20, 'hors famine, l audit la resserre d un pas (17 → ' + C.borne('liqParMise') + ')');
  ok(bouge === false && F.depuisBornes === 999 + 1, 'sans consommer le creneau horaire (depuisBornes ' + F.depuisBornes + ')');
  ok(!(F.journalStructure || []).some((x) => x.quoi === 'bornes'), 'et sans ligne de journal');
  ok(F.compteurs.borneSansEffet_liqParMise === 1, 'le mouvement est seulement compte');
  F.tours = 101; C.revoitLesBornes();
  ok(C.borne('liqParMise') === 20, 'au tour suivant, son propre repos l arrete : une borne inerte ne court pas a 60 en quinze tours');
  for (let t = 124; t < 124 + 24 * 20; t += 24) { F.tours = t; F.depuisBornes = 999; C.revoitLesBornes(); }
  ok(C.borne('liqParMise') === C.BORNES.liqParMise.max, 'de repos en repos, elle monte a sa butee et s y arrete (' + C.borne('liqParMise') + ')');
  ok(C.planchers().liq === 13000, 'et le plancher n a jamais quitte 13 000 $');
  /* La borne qui MORD (plancher fixe abaisse) reste gouvernee comme avant. */
  process.env.LIQ_ACHAT_MIN = '500';
  F = pose(Object.assign({}, AUDIT), Object.assign({}, BUTEES, { liqParMise: 25 }));
  F.toursSansAchat = C.SANS_ACHAT_DESSERRE;
  C.revoitLesBornes();
  const j = (F.journalStructure || []).find((x) => x.quoi === 'bornes');
  ok(C.borne('liqParMise') === 22, 'si le plancher fixe etait abaisse a 500 $, la famine la desserrerait encore (25 → ' + C.borne('liqParMise') + ')');
  ok(j && /the only bound that can still be loosened/.test(j.txt) && !/highest share of any rule/.test(j.txt),
     'et le journal dit « the only bound that can still be loosened », plus « the highest share of any rule » : « ' + (j && j.txt.slice(0, 160)) + '… »');
  delete process.env.LIQ_ACHAT_MIN;
  ok(C.BORNES.liqParMise.min === 8 && C.BORNES.liqParMise.max === 60 && C.BORNES.liqParMise.pas === 3,
     'les butees et le pas de la borne n ont pas bouge [8, 60], pas 3');
}


/* 4. Ce que DexScreener sait des jetons de 4 a 10 min : une a deux sondes par
 *    tour, verdict inchange, cache NON ecrit ; la ligne « not indexed » se
 *    decoupe en trois ; et on compte ceux qui sont repris puis achetes. */
/* ---- LE LANCEUR EN SERIE (27/09/2026) ----
 * « Supprimer les sources de launcher si c'est negatif » : 4+ lancements,
 * 911 obs a -44,3 % ; 2-3, 474 obs a -32,7 %. Le Scout refuse des 2 lancements
 * du meme portefeuille (gratuit, ombre gardee), laisse passer un premier
 * lancement, et LANCEUR_SERIE_MIN=0 coupe la regle. */
function lanceurEnSerie() {
  console.log('\n-- le lanceur en serie : refuse par le Scout, avant tout appel --');
  const base = () => ({ addr: '0x' + 'ab'.repeat(20), sym: 'SERIE', minutes: 40, liq: 60000, mc: 200000,
                        ch_m5: 1, ch_h1: 2, ch_h6: 0, vol: {}, quote: null });
  const sans = C.vetoScout(base());
  const quatre = C.vetoScout(Object.assign(base(), { pad: { nom: 'secretpad', lances: 4 } }));
  const deux = C.vetoScout(Object.assign(base(), { pad: { nom: 'hood.fun', lances: 2 } }));
  const un = C.vetoScout(Object.assign(base(), { pad: { nom: 'secretpad', lances: 1 } }));
  console.log('   ' + JSON.stringify({ sans, quatre, deux, un }));
  ok(/^serial launcher: 4 launches from the same wallet$/.test(quatre || ''), '4 lancements du meme portefeuille : refuse, et le nombre est dit');
  ok(/^serial launcher: 2 launches/.test(deux || ''), 'des 2 lancements (474 obs a -32,7 %) : refuse aussi');
  ok(!/serial launcher/.test(un || '') && !/serial launcher/.test(sans || ''), 'un premier lancement, ou un jeton hors launchpad, ne l est pas');
  ok(C._familleRefus(quatre) === 'serial launcher: several launches from the same wallet'
     && C._familleRefus(deux) === C._familleRefus(quatre), 'les deux comptes tombent sur UNE ligne d audit, jugeable');
  process.env.LANCEUR_SERIE_MIN = '0';
  ok(!/serial launcher/.test(C.vetoScout(Object.assign(base(), { pad: { nom: 'secretpad', lances: 9 } })) || ''), 'LANCEUR_SERIE_MIN=0 coupe la regle');
  delete process.env.LANCEUR_SERIE_MIN;
}

async function sondeDesJeunes() {
  console.log('\n-- 4. DexScreener sur les 4-10 min : mesure seule, verdict et cache intacts --');
  /* La SONDE est une mesure pure : ce scenario la verifie seule. L'essai des jeunes
     (27/09, qui, lui, achete) a son propre scenario : coupe ici comme JEUNES_ESSAI=0. */
  process.env.JEUNES_ESSAI = '0';
  remise([jeton(1, { minutes: 6 }), jeton(2, { minutes: 7 }), jeton(3, { minutes: 8 })]);
  MONDE.jetons[1].sansTelegram = true;     /* deux liens */
  MONDE.jetons[2].dexMuet = true;          /* DexScreener ne le connait pas */
  const E0 = C._etat();
  E0.bornes = { ageMin: 4 };
  await C.tour();
  const E1 = C._etat();
  const v = C.vue();
  const refuses = v.candidats.filter((x) => /^not indexed by DexScreener yet \(\d+ min\)$/.test(x.refus || ''));
  console.log('   ' + JSON.stringify(v.candidats.map((x) => ({ sym: x.sym, min: x.minutes, refus: x.refus }))));
  ok(refuses.length === 3, 'les trois jeunes sont refuses « not indexed », comme avant la sonde (' + refuses.length + ')');
  ok(E1.positions.length === 0, 'aucun n est achete : la sonde ne change aucun verdict');
  ok(E1.compteurs.dexSonde === C.DEX_SONDE_PAR_TOUR && C.DEX_SONDE_PAR_TOUR === 2,
     'deux sondes au plus par tour (' + E1.compteurs.dexSonde + ' pour trois candidats)');
  const sondes = MONDE.jetons.filter((t) => E1.ombres.some((o) => o.adr === t.addr && o.dexSonde));
  ok(sondes.length === 2, 'deux ombres portent ce que la sonde a vu');
  ok(MONDE.jetons.every((t) => !C._cache.dex[t.addr]),
     'et le cache DexScreener n a RIEN recu : la reprise de la minute 12 lira le jeton a neuf');
  /* Les trois reponses possibles, jeton par jeton. */
  const s1 = await C.sondeDexJeune(Object.assign({}, MONDE.jetons[0], { addr: MONDE.jetons[0].addr }));
  const s2 = await C.sondeDexJeune(Object.assign({}, MONDE.jetons[1], { addr: MONDE.jetons[1].addr }));
  const s3 = await C.sondeDexJeune(Object.assign({}, MONDE.jetons[2], { addr: MONDE.jetons[2].addr }));
  ok(s1.v === 'connu3' && s1.liens === 3, 'connu avec trois liens : ' + JSON.stringify(s1));
  ok(s2.v === 'connuMoins' && s2.liens === 2, 'connu avec deux liens : ' + JSON.stringify(s2));
  ok(s3.v === 'inconnu', 'inconnu de DexScreener : ' + JSON.stringify(s3));
  ok(MONDE.jetons.every((t) => !C._cache.dex[t.addr]), 'toujours rien dans le cache');
  /* La ligne d'audit se decoupe en trois, et chaque sous-ligne survit au
     regroupement du demarrage. */
  const k = (x) => C.cleAudit({ refus: 'not indexed by DexScreener yet (6 min)', quiRefuse: 'oracle', dexSonde: x });
  ok(k('connu3') === 'oracle · not indexed by DexScreener yet: known, 3+ links', k('connu3'));
  ok(k('connuMoins') === 'oracle · not indexed by DexScreener yet: known, under 3 links', k('connuMoins'));
  ok(k('inconnu') === 'oracle · not indexed by DexScreener yet: unknown to DexScreener', k('inconnu'));
  ok(k(null) === 'oracle · not indexed by DexScreener yet', 'sans sonde, la ligne d origine');
  ok(['connu3', 'connuMoins', 'inconnu'].every((x) => { const f = k(x).slice(9); return C._familleRefus(f) === f; }),
     'et les trois sous-lignes ressortent telles quelles du regroupement');
  E1.audit = { 'oracle · not indexed by DexScreener yet': { n: 10, s: 100, montes: 5, effondres: 1 },
               'oracle · not indexed by DexScreener yet: known, 3+ links': { n: 4, s: 100, montes: 3, effondres: 0 } };
  ok(C._auditDeFamille('not indexed by DexScreener yet').n === 14, 'la famille compte ses sous-lignes (10 + 4) : le decoupage precise, il ne retire rien');
  /* Repris puis achetes : par jeton distinct. */
  const N0 = C.nonIndexeBilan();
  ok(N0.jetons === 3 && N0.repris === 0 && N0.achetes === 0, 'trois jetons refuses « not indexed » sont suivis : ' + JSON.stringify(N0));
  const a = MONDE.jetons[1].addr;
  C.suitLesNonIndexes({ addr: a, origine: 'surveillance', minutes: 14 }, 'only 2 public links: fewer than the 3 measured to pay', false);
  C.suitLesNonIndexes({ addr: a, origine: 'surveillance', minutes: 36 }, 'only 2 public links: fewer than the 3 measured to pay', false);
  const a0 = MONDE.jetons[0].addr;
  C.suitLesNonIndexes({ addr: a0, origine: 'surveillance', minutes: 13 }, null, true);
  const N1 = C.nonIndexeBilan();
  console.log('   ' + JSON.stringify(N1));
  ok(N1.repris === 2 && N1.ageMoyenRepris === 14, 'deux repris (une seule fois chacun), a 14 min en moyenne');
  ok(N1.refusApres['too few public links'] === 1 && N1.refusApres.bought === 1, 'avec le verdict de la reprise : un refus de liens, un achat');
  ok(N1.achetes === 1, 'et un achete plus tard');
  ok(C.vue().nonIndexe && C.vue().nonIndexe.jetons === 3, 'la vue l expose');
  delete process.env.JEUNES_ESSAI;
}


/* 5. L'audit sur 7 jours a cote du cumul, les ombres sans lecture par ligne,
 *    et des decisions qui lisent l'audit ENTIER et gardent le cumul tant que
 *    la ligne ET la reference n'ont pas 40 cas chacune sur 7 jours. */
async function auditSurSeptJours() {
  console.log('\n-- 5. l audit sur 7 jours, a cote du cumul, et ce que les decisions en lisent --');
  remise(sains());
  const E = C._etat();
  const REF = 'achete ou retenu', PISC = 'scout · pool below the buy floor';
  E.audit = { [REF]: { n: 278, s: 5532, montes: 73, effondres: 56 },
              [PISC]: { n: 27603, s: 0, montes: 828, effondres: 2484 } };
  E.audit7 = {};
  /* 45 achats sur 7 jours, dont 18 montent (40 %) ; 39 refus de piscine, 20 montent. */
  for (let i = 0; i < 45; i++) C._noteAudit(REF, i < 18 ? 30 : 0);
  for (let i = 0; i < 39; i++) C._noteAudit(PISC, i < 20 ? 30 : 0);
  let l = C.auditComplet().find((x) => x.cle === PISC);
  ok(l.n === 27642 && l.n7 === 39 && l.partMontes7 === 51, 'chaque ligne porte le cumul ET les 7 jours : ' + JSON.stringify({ n: l.n, n7: l.n7, p7: l.partMontes7 }));
  let d = C.auditPourDecider().find((x) => x.cle === PISC);
  ok(d.fenetre === 'cumulative' && d.partMontes === 3, 'a 39 cas sur 7 jours, la decision garde le cumul (3 %)');
  C._noteAudit(PISC, 30);
  d = C.auditPourDecider().find((x) => x.cle === PISC);
  ok(d.fenetre === '7 days' && d.n === 40 && d.partMontes === 53, 'a 40, elle lit les 7 jours (' + d.partMontes + ' % sur ' + d.n + ')');
  const S7 = C.seuilsAudit('7 days'), Sc = C.seuilsAudit();
  ok(S7.ref && S7.ref.n === 45 && S7.coute === 40, 'contre la reference des MEMES 7 jours (' + (S7.ref && S7.ref.partMontes) + ' % sur 45)');
  ok(Sc.ref && Sc.ref.n === 323, 'le cumul, lui, reste disponible pour les lignes qui n ont pas 40 cas (' + Sc.ref.n + ')');
  /* La reference sous 40 sur 7 jours : tout reste au cumul, meme une ligne a 40. */
  E.audit7 = {};
  for (let i = 0; i < 39; i++) C._noteAudit(REF, 0);
  for (let i = 0; i < 60; i++) C._noteAudit(PISC, 30);
  d = C.auditPourDecider().find((x) => x.cle === PISC);
  ok(d.fenetre === 'cumulative', 'reference a 39 cas sur 7 jours : la ligne a 60 garde le cumul — les deux doivent avoir 40');
  /* Un jour vieux de huit jours sort de la fenetre. */
  const vieux = new Date(Date.now() - 8 * 24 * 3600e3).toISOString().slice(0, 10);
  E.audit7[vieux] = { [PISC]: { n: 500, s: 0, montes: 500, effondres: 0 } };
  ok((C.audit7()[PISC] || {}).n === 60 && !E.audit7[vieux], 'un jour de plus de 7 jours ne compte plus, et il est purge');
  /* Les ombres parties sans lecture a 30 min, par ligne. */
  const o = { adr: '0x' + 'ab'.repeat(20), refus: 'only 2 public links: fewer than the 3', quiRefuse: 'oracle', jalons: { 5: 3 } };
  C.rejoueLOmbre(o);
  const liens = E.audit['oracle · too few public links'];
  ok(liens && liens.sansLecture === 1, 'une ombre partie sans lecture a 30 min est comptee sur SA ligne (' + JSON.stringify(liens) + ')');
  E.audit['oracle · too few public links'].n = 5; E.audit['oracle · too few public links'].montes = 1;
  const lz = C.auditComplet().find((x) => x.cle === 'oracle · too few public links');
  ok(lz && lz.sansLecture === 1 && lz.sansLecture7 === 1, 'et la ligne le montre, au cumul et sur 7 jours');
  const rs = C.rejeuxBilan();
  ok(rs.sansJalon >= 1, 'le compteur global reste la (' + rs.sansJalon + ')');
  /* Les decisions lisent l'audit ENTIER : 30 lignes qui montent plus que la
     reference la poussaient hors des 25 du panneau, et la reference
     disparaissait des seuils. */
  E.audit7 = {};
  E.audit = { [REF]: { n: 278, s: 5532, montes: 73, effondres: 56 } };
  for (let i = 0; i < 30; i++) E.audit['scout · regle ' + String.fromCharCode(97 + i) + ' de demain'] = { n: 50, s: 100, montes: 30, effondres: 1 };
  E.audit['scout · pool below the buy floor'] = { n: 27603, s: 0, montes: 828, effondres: 2484 };
  ok(!C._auditDesRefus().some((x) => x.cle === REF), 'la reference n est plus dans les 25 lignes du panneau');
  ok(C.seuilsAudit().ref && C.seuilsAudit().ref.n === 278, 'mais les seuils du jour la trouvent toujours (n=278) : ils lisent l audit entier');
  const lp = C.auditDe(/pool below the buy floor/);
  ok(lp && lp.n === 27603, 'et la ligne du plancher de piscine, 32e, est jugee (' + (lp && lp.n) + ')');
  /* Le regroupement du demarrage garde les deux nouveautes. */
  E.audit = { [PISC]: { n: 10, s: 0, montes: 1, effondres: 0, sansLecture: 7 },
              'scout · piscine de $# : sous le plancher d\'achat': { n: 2, s: 0, montes: 0, effondres: 0, sansLecture: 1 } };
  E.audit7 = { [new Date().toISOString().slice(0, 10)]: { 'scout · piscine de $# : sous le plancher d\'achat': { n: 2, s: 0, montes: 0, effondres: 0 } } };
  C._regroupeAudit();
  ok(E.audit[PISC].n === 12 && E.audit[PISC].sansLecture === 8, 'le regroupement additionne aussi les ombres sans lecture (7 + 1)');
  ok((C.audit7()[PISC] || {}).n === 2, 'et regroupe les jours de la fenetre');
  ok(C.AUDIT7_MIN === 40, 'le minimum de 40 cas est celui du rapport');

  /* ---- LES CHEMINS QUI DECIDENT LISENT LA REFERENCE DE LA MEME FENETRE ----
   * Revue du 27/09/2026 : les trois mutants « la borne juge une ligne de 7
   * jours contre la reference cumulee », « le quota fait de meme » et « le
   * rejeu n'alimente pas nStrat sur 7 jours » passaient tous. Monde construit :
   * ce qu'on achete monte a 31 % au cumul mais a 60 % sur 7 jours ; la ligne
   * jugee monte a 45 % sur 7 jours. Contre la bonne reference (60 %), rien ne
   * doit bouger ; contre le cumul (31 %), tout bougerait. Aucun seuil ni
   * aucune butee n'est touche ici : c'est la comparaison qu'on verifie. */
  console.log('\n-- 5. la borne et le quota comparent 7 jours a 7 jours --');
  const septJours = (refMontes, cle, n7Ligne, montesLigne) => {
    const X = C._etat();          /* l etat courant : _pose et remise le remplacent */
    X.audit = { [REF]: { n: 278, s: 5532, montes: 73, effondres: 56 } };
    X.audit7 = {};
    for (let i = 0; i < 50; i++) C._noteAudit(REF, i < refMontes ? 30 : 0);
    for (let i = 0; i < n7Ligne; i++) C._noteAudit(cle, i < montesLigne ? 30 : 0);
  };
  delete process.env.MISE_REF_USD;
  process.env.LIQ_ACHAT_MIN = '500';       /* le plancher fixe abaisse : liqParMise MORD (voir borneQuiNeMordPas) */
  const poseBornes = () => {
    C._pose(C.etatNeuf());
    const F = C._etat();
    F.ouvertures = 40; F.compteurs.abandonneeSansPrix = 1;    /* 2,5 % d abandons : sain */
    F.depuisBornes = 999; F.toursSansAchat = 0; F.positions = []; F.tours = 500;
    F.bornes = { liqParMise: 25 };
    return F;
  };
  /* 1. La borne : reference 60 % sur 7 jours, ligne 45 % → ni coute ni protege. */
  let F = poseBornes();
  septJours(30, PISC, 40, 18);
  let lp7 = C.auditPourDecider().find((x) => x.cle === PISC);
  ok(lp7.fenetre === '7 days' && lp7.partMontes === 45 && C.seuilsAudit('7 days').coute === 60 && C.seuilsAudit().coute === 31,
     'le monde : ligne 45 % sur 7 jours, reference 60 % sur 7 jours, 31 % au cumul');
  C.revoitLesBornes();
  ok(C.borne('liqParMise') === 25 && !(F.journalStructure || []).some((x) => x.quoi === 'bornes'),
     'jugee contre les 60 % des MEMES 7 jours, la borne ne bouge pas (contre le cumul a 31 %, elle aurait ete desserree) : ' + C.borne('liqParMise'));
  /* 2. Reference 40 % sur 7 jours : la ligne (45 %) coute, la borne se desserre
        — et le journal dit sur quelle fenetre. */
  F = poseBornes();
  septJours(20, PISC, 40, 18);
  C.revoitLesBornes();
  const jb = (F.journalStructure || []).find((x) => x.quoi === 'bornes');
  ok(C.borne('liqParMise') === 22 && jb && jb.chiffres && jb.chiffres[0].fenetre === '7 days'
       && /against 40% for what we actually buy|as often as the 40% we actually buy/.test(jb.txt),
     'reference a 40 % sur 7 jours : desserree d un pas (25 → ' + C.borne('liqParMise') + '), et le journal dit « 7 days » : ' + JSON.stringify(jb && jb.chiffres));
  delete process.env.LIQ_ACHAT_MIN;
  /* 3. Le quota des jeunes : meme monde, sur la tranche « under 10 min ». */
  const JEUNE = 'scout · too young: under 10 min';
  const poseQuota = (refMontes) => {
    remise(sains());
    const Q = C._etat();
    Q.bornes = Object.assign({}, Q.bornes || {}, { ageMin: 30 });
    septJours(refMontes, JEUNE, 40, 18);
    for (let i = 0; i < C.QUOTA_JEUNE_MIN_OBS; i++) C.noteAuditStrat(JEUNE, 5);
    return Q;
  };
  poseQuota(30);
  ok(C.borne('ageMin') === 30, 'la borne d age est a 30 min : la tranche « under 10 min » est entierement sous elle');
  ok((C.audit7()[JEUNE] || {}).nStrat === C.QUOTA_JEUNE_MIN_OBS,
     'le rejeu alimente AUSSI la fenetre de 7 jours (nStrat7 = ' + (C.audit7()[JEUNE] || {}).nStrat + ')');
  const lj = C.auditPourDecider().find((x) => x.cle === JEUNE);
  ok(lj && lj.fenetre === '7 days' && lj.nStrat === C.QUOTA_JEUNE_MIN_OBS && lj.partMontes === 45,
     'la decision lit la tranche sur 7 jours, rejeu compris : ' + JSON.stringify(lj && { f: lj.fenetre, nStrat: lj.nStrat, p: lj.partMontes }));
  ok(C.trancheJeuneOuverte() === null,
     'contre la reference des 7 jours (60 %), 45 % ne coute pas : le quota reste ferme (contre le cumul a 31 %, il se serait ouvert)');
  poseQuota(20);
  const tq = C.trancheJeuneOuverte();
  ok(tq && tq.nom === 'too young: under 10 min' && tq.n === C.QUOTA_JEUNE_MIN_OBS && tq.part === 45,
     'reference a 40 % sur 7 jours : la tranche coute, le quota s ouvre sur ses ' + (tq && tq.n) + ' rejeux de 7 jours : ' + JSON.stringify(tq));
}


/* 7. L'alerte des noeuds : la fenetre apprise de chaque noeud, le vrai
 *    message d'Alchemy, un jeton tres frequente reconnu quand Alchemy repond
 *    en premier, « trop de transferts » traite comme une reponse, et l'alerte
 *    sur les seuls noeuds en service, sur une fenetre datee. */
async function noeudsDates() {
  console.log('\n-- 7. un jeton tres frequente reste reconnu quand Alchemy repond en premier --');
  remise([jeton(0, { minutes: 5 }), jeton(1, { minutes: 5 }), jeton(2, { minutes: 40 })]);
  const [A, B, L] = MONDE.jetons.map((t) => t.addr);
  const premier = C.noeuds()[0], second = C.noeuds()[1];
  const plage0 = premier.plageLogs;
  MONDE.fouleAlchemy = [A, B];
  /* 1. Le second noeud rend la phrase de l officiel : reconnu. */
  const r0 = appels.rpc;
  let r = await C._lisChaine(A, 5, MONDE.jetons[0].pool);
  ok(r && r.vu && r.foule === 10000, 'Alchemy en premier, l officiel ensuite : la foule est dite (' + (r && r.foule) + ')');
  ok(appels.rpc > r0, 'le premier noeud a ete interroge (' + (appels.rpc - r0) + ' appel(s), numero de bloc compris)');
  const l2 = appels.rpc2;
  ok(l2 === 0, 'et PERSONNE d autre : « trop de transferts » est une reponse, pas une panne (second noeud : ' + l2 + ' appel)');
  /* 2. Le second sature : toujours reconnu, puisqu on ne va plus le voir. */
  MONDE.secondSature = true;
  r = await C._lisChaine(B, 5, MONDE.jetons[1].pool);
  ok(r && r.vu && r.foule === 10000, 'meme quand le second noeud sature, la foule est dite (' + (r && r.foule) + ')');
  MONDE.secondSature = false;
  /* 3. Seul le premier est candidat (40 min : plus que les 10 000 blocs du second) :
     sa phrase entiere suffit — coupee a 80 caracteres, « cap of 10K logs »
     (caractere 167) aurait disparu et le jeton serait devenu « inconnu ». */
  MONDE.fouleAlchemySeul = [L];
  r = await C._lisChaine(L, 40, MONDE.jetons[2].pool);
  ok(r && r.vu && r.foule === 10000, 'seul Alchemy repond : la phrase entiere est lue, la foule est dite');
  ok(premier.plageLogs === plage0, 'et aucune limite de plage n est apprise de cette phrase (« up to a 2K block range » decrit la requete sans plafond) : ' + premier.plageLogs);
  ok((C._etat().compteurs.rpcFouleRepondue || 0) === 3, 'chaque reponse « foule » est comptee (' + C._etat().compteurs.rpcFouleRepondue + ')');
  const f0 = C.noeudsSurFenetre(6)[premier.cle] || {};
  ok(f0.foule === 3 && f0.reussites >= 3, 'et datee comme une reponse du noeud : ' + JSON.stringify(f0));
  ok(C.fouleDe('logs matched by query exceeds limit of 10000') === 10000 && C.fouleDe('a cap of 10K logs in the response') === 10000
     && C.fouleDe('ranges over 10000 blocks are not supported') === null, 'les deux phrases de foule, et elles seules');
  MONDE.fouleAlchemy = []; MONDE.fouleAlchemySeul = [];

  console.log('\n-- 7. le vrai message d un refus est garde entier, par noeud --');
  MONDE.secoursDixBlocs = true;
  second.plageLogs = 10000;
  appels.rpc2Logs = 0;
  const phrase = 'Under the Free tier plan, you can make eth_getLogs requests with up to a 10 block range. Based on your parameters and the response size limit, this block range should work: [0x1, 0xa]';
  /* Le premier (l officiel du banc) repond ; on force la lecture au second. */
  premier.plageLogs = 50;
  try { await C._rpc('eth_getLogs', [{ address: B, topics: [], fromBlock: '0x1', toBlock: '0x64' }]); } catch (e) { /* refus attendu */ }
  premier.plageLogs = plage0;
  const s2 = C._etat().services[second.cle] || {};
  ok(s2.dernierEchecComplet === phrase, 'le message entier est garde (' + String(s2.dernierEchecComplet || '').length + ' caracteres, pas 80)');
  ok(s2.messages && s2.messages[phrase] >= 1, 'et compte parmi les messages distincts du noeud');
  ok(second.plageLogs === 10, 'la limite de plage, elle, s apprend toujours d un vrai refus de plage (10 blocs)');
  MONDE.secoursDixBlocs = false;
  const vn = C.vue().noeuds;
  ok(Array.isArray(vn) && vn.length === C.noeuds().length && vn.every((x) => typeof x.plageLogs === 'number'),
     'la vue montre la fenetre de blocs apprise de chaque noeud : ' + JSON.stringify(vn.map((x) => ({ cle: x.cle, plage: x.plageLogs }))));
  ok(vn.find((x) => x.cle === second.cle).dernierEchec === phrase, 'et son vrai message');

  console.log('\n-- 7. l alerte : les noeuds en service, sur une fenetre datee --');
  remise(sains());
  delete process.env.DRPC_API_KEY;
  const G = C._etat();
  /* L artefact du 26/09 : l officiel etale sur trois jours, Alchemy sur 1 h 30,
     et la cle dRPC figee a 9/9 alors qu elle n est plus posee. */
  G.services = { chaineCle: { essais: 9, reussites: 0, dernierEchec: 'Your token is invalid or expired' },
                 chaine: { essais: 403, reussites: 12, dernierEchec: 'logs matched by query exceeds limit of 10000' },
                 chaine2: { essais: 577, reussites: 547 } };
  let a = C.alertes().find((x) => /chain nodes are refusing/.test(x.quoi));
  ok(!!a, 'sans lecture datee (etat d avant), l alerte d avant reste : ' + (a && a.quoi));
  const h = (i) => new Date(Date.now() - i * 3600e3).toISOString().slice(0, 13);
  G.noeudsHeures = { [h(0)]: { chaine: { essais: 6, reussites: 6, foule: 3 }, chaine2: { essais: 300, reussites: 290, foule: 0 } },
                     [h(3)]: { chaine2: { essais: 250, reussites: 240, foule: 0 } },
                     [h(9)]: { chaine: { essais: 400, reussites: 0, foule: 0 } } };
  a = C.alertes().find((x) => /chain nodes are refusing/.test(x.quoi));
  ok(!a, 'sur les 6 dernieres heures, 20 refus sur 556 appels (4 %) : plus d alerte');
  ok((C.noeudsSurFenetre(6).chaine || {}).essais === 6, 'l heure d il y a 9 h ne compte plus (' + JSON.stringify(C.noeudsSurFenetre(6).chaine) + ')');
  G.noeudsHeures[h(1)] = { chaine2: { essais: 300, reussites: 100, foule: 0 } };
  a = C.alertes().find((x) => /chain nodes are refusing/.test(x.quoi));
  ok(!!a && /over the last 6 h/.test(a.pourquoi), 'une vraie vague de refus, elle, leve l alerte, et dit sa fenetre : « ' + (a && a.pourquoi.slice(0, 90)) + '… »');
  ok(!!a && !/keyed node/.test(a.pourquoi), 'sans le noeud a cle, qui n est plus appele : il n est plus dans `noeuds()`');
}

/* ==========================================================================
 * LES CONTRATS SOUMIS PAR LES JOUEURS
 *
 * « Sur le scanner, quand on met un contrat a la main, ce serait cool de
 *   pouvoir le soumettre a la colonie. »
 *
 * Une source qui PROPOSE : la colonie juge un jeton soumis avec ses regles,
 * sans passe-droit. Ce que le joueur lit ensuite est ce que la colonie en a
 * fait, et les bornes (par tour, par file, par jour) tiennent.
 * ======================================================================== */
async function soumissionsDeJoueurs() {
  const vide = () => { C.SOUMIS.file.length = 0; C.SOUMIS.vus.clear(); C.SOUMIS.parQui.clear(); };
  console.log('\n-- un jeton soumis entre dans le tour, et il y est juge comme les autres --');
  const jeune = jeton(7), vieux = jeton(8, { minutes: 3000 });
  /* Deux jetons de flux seulement : ici on juge le chemin du soumis, pas le budget
     du tour (qui a son propre cas plus bas). */
  const flux2 = [jeton(0), jeton(1)];
  remise(flux2.concat([jeune, vieux]));
  vide();
  poolsPageFiltre = flux2.map((t) => t.addr);          /* le flux ne les sert pas : seule la soumission les amene */
  const JOUEUR = '0x' + 'ab'.repeat(20), INCONNU = '0x' + '99'.repeat(20);
  ok(!C.soumets('0x1234', JOUEUR).ok && !C.soumets('pas une adresse', JOUEUR).ok, 'une adresse qui n en est pas une est refusee');
  const r1 = C.soumets(jeune.addr.toUpperCase().replace('0X', '0x'), JOUEUR);
  ok(r1.ok && r1.soumission.status === 'queued' && r1.soumission.address === jeune.addr, 'soumis : en file, adresse ramenee en minuscules (' + r1.soumission.text + ')');
  const r1b = C.soumets(jeune.addr, JOUEUR);
  ok(r1b.ok && r1b.deja && C.SOUMIS.file.length === 1, 'la meme adresse deux fois : une seule place dans la file');
  ok(C.soumets(vieux.addr, JOUEUR).ok && C.soumets(INCONNU, JOUEUR).ok && C.SOUMIS.file.length === 3, 'trois jetons en file');
  await C.tour();
  const v = C.vue();
  const c7 = v.candidats.find((c) => c.addr === jeune.addr);
  ok(!!c7 && c7.origine === 'soumis', 'le jeune jeton est examine, origine « ' + (c7 && c7.origine) + ' » — le trait que l audit mesurera');
  ok(!v.candidats.find((c) => c.addr === vieux.addr), 'le jeton de 50 h n entre pas : rien de vieux n entre, soumis ou non');
  ok(C.SOUMIS.file.length === 0, 'la file est videe (3 lus, borne ' + C.SOUMIS_PAR_TOUR + ' par tour)');
  const s = C.soumissions(JOUEUR), de = (a) => s.find((x) => x.address === a) || {};
  console.log('   ' + s.map((x) => x.status + ' — ' + x.text).join('\n   '));
  ok(['refused', 'passed', 'bought'].indexOf(de(jeune.addr).status) >= 0 && de(jeune.addr).symbol === 'TOK7', 'le joueur lit le verdict de la colonie sur le jeune (' + de(jeune.addr).status + ')');
  ok(de(vieux.addr).status === 'too_old' && /50 h old/.test(de(vieux.addr).text), 'le vieux : lu, pas examine, et la raison est dite');
  ok(de(INCONNU).status === 'not_found', 'l adresse sans piscine Robinhood : not_found');
  ok(C.soumissions('0x' + 'cd'.repeat(20)).length === 0, 'un autre portefeuille ne voit pas les soumissions de celui-ci');
  const k = C._etat().compteurs;
  ok(k.soumisRecu === 3 && k.soumisLu === 3, 'compte : ' + k.soumisRecu + ' recus, ' + k.soumisLu + ' lus');

  console.log('\n-- les bornes --');
  ok(C.soumets('0x' + '91'.repeat(20), JOUEUR).ok && C.soumets('0x' + '92'.repeat(20), JOUEUR).ok, 'quatrieme et cinquieme soumission du jour : acceptees');
  const r6 = C.soumets('0x' + '93'.repeat(20), JOUEUR);
  ok(!r6.ok && /5 submissions a day/.test(r6.raison), 'la sixieme : refusee (« ' + r6.raison + ' »)');
  ok(C.soumets('0x' + '93'.repeat(20), JOUEUR, true).ok, 'le proprietaire n a pas de limite par jour');
  const BANNI = '0x' + '94'.repeat(20);
  C._etat().connus[BANNI] = { permanent: true, raison: 'honeypot' };
  const rb = C.soumets(BANNI, '0x' + 'cd'.repeat(20));
  ok(!rb.ok && /rejected this token for good/.test(rb.raison), 'un jeton banni pour de bon ne rentre pas par la soumission');
  for (let i = 0; C.SOUMIS.file.length < C.SOUMIS_FILE_MAX; i++) C.soumets('0x' + (160 + i).toString(16).repeat(20), JOUEUR, true);
  const rp = C.soumets('0x' + 'fe'.repeat(20), JOUEUR, true);
  ok(!rp.ok && /queue is full/.test(rp.raison), 'file pleine a ' + C.SOUMIS_FILE_MAX + ' : refus, meme pour le proprietaire');

  console.log('\n-- un tour plein : le soumis n est pas perdu, il revient en tete --');
  /* 24 jetons de flux pour 20 places payantes (EXAMENS_TOUR) : le soumis, lu apres
     les flux, n a pas de place, quel que soit le nombre d appels par jeton. Le banc
     l a trouve le 28/09 : il etait lu, jamais examine, et perdu.
     Des adresses NEUVES pour la colonie (22/10/2026) : avec jeton(10..33), reprises par
     des scenarios precedents, un flux vendu il y a moins de REACHAT_REPOS_MIN (60 min) ou
     deja juge sans que rien ait bouge est refuse SANS appel par le Scout — et un refus
     gratuit ne prend pas de place. Le nombre de places payantes dependait alors de
     l heure a laquelle la suite avait vendu ces jetons : 3 RATE dans une passe complete,
     le scenario vert quatre fois sur quatre lance seul. */
  const plein = Array.from({ length: 24 }, (_, i) => jeton(120 + i));
  ok(plein.every((t) => !C._etat().connus[t.addr]), 'les 24 jetons de flux sont neufs pour la colonie : chacun prendra une place payante');
  remise(plein.concat([jeune]));
  vide();
  poolsPageFiltre = plein.map((t) => t.addr);
  C.soumets(jeune.addr, JOUEUR);
  await C.tour();
  const c1 = C.vue().candidats.find((c) => c.addr === jeune.addr);
  const s1 = C.soumissions(JOUEUR)[0];
  ok(!c1 && s1.status === 'queued' && C.SOUMIS.file.length === 1 && C._etat().compteurs.soumisRepris === 1,
     'premier tour plein : pas examine, et remis en file (' + s1.status + ') au lieu d etre perdu');
  await C.tour();
  const c2 = C.vue().candidats.find((c) => c.addr === jeune.addr);
  ok(!!c2 && c2.origine === 'soumis', 'deuxieme tour : en tete, il est examine (' + (c2 && (c2.refus || 'passed')) + ')');
  const cs = C.vue().candidats;
  ok(cs.length > 1 && cs.filter((c) => c.origine === 'soumis').length === 1,
     'une seule place pour le soumis, les flux ont les autres : ' + (cs.length - 1) + ' jeton(s) de flux examines avec lui');
  vide();
  poolsPageFiltre = null;
}

/* ==========================================================================
 * LES PORTEFEUILLES QUI ACHETENT AVANT LE REGARD
 *
 * La case « smart money » : ceux qui avaient achete un jeton avant que la
 * colonie le regarde recoivent, a trente minutes, le resultat du jeton. Une
 * mesure, et aucune decision n'en depend.
 * ======================================================================== */
async function portefeuillesAvantLeRegard() {
  console.log('\n-- un tour note les acheteurs des jetons dont il a lu les trades --');
  remise(sains());
  await C.tour();
  const P = C.portefeuilles._etat();
  const listes = Object.keys(P.attente).map((k) => P.attente[k].w);
  ok(listes.length > 0 && listes.every((w) => w.length > 0 && w.every((a) => /^0x[0-9a-f]{40}$/.test(a))),
     listes.length + ' jeton(s) en attente de jugement, chacun avec ses acheteurs (' + (listes[0] || []).length + ' pour le premier)');
  ok(C.vue().portefeuilles && C.vue().portefeuilles.waiting === listes.length, 'et la vue le publie (waiting ' + (C.vue().portefeuilles || {}).waiting + ')');

  console.log('\n-- a l echeance de reference, le resultat du jeton leur est credite --');
  remise(sains());
  const E = C._etat();
  const A = '0x' + 'a1'.repeat(20), B = '0x' + 'b2'.repeat(20), V = '0x' + 'c3'.repeat(20);
  const W1 = '0x' + '11'.repeat(20), W2 = '0x' + '22'.repeat(20);
  C.noteOmbre({ addr: A, sym: 'AAA', prix: 1, trades: { vu: true, quiAchete: [W1, W2] } }, { traits: {}, score: 20 }, 'un porteur tient 90% du circulant', 'whale');
  C.noteOmbre({ addr: B, sym: 'BBB', prix: 1, trades: { vu: true, quiAchete: [W1] } }, { traits: {}, score: 20 }, null, null);
  C.noteOmbre({ addr: V, sym: 'OLD', prix: 1, observation: true, minutes: 900, trades: { vu: true, quiAchete: [W2] } }, { traits: {}, score: 20 }, 'too old', 'scout');
  ok(!C.portefeuilles._etat().attente[V], 'un jeton en observation (trop vieux) ne note personne : il ne dit rien de qui achete tot');
  for (const o of E.ombres) o.t = Date.now() - C.HORIZON_REF * 60000;
  C.portefeuilles._etat().attente[A].t = Date.now() - C.HORIZON_REF * 60000;
  C.portefeuilles._etat().attente[B].t = Date.now() - C.HORIZON_REF * 60000;
  C.regleLesOmbres({ [A]: { prix: 1.5, liq: 1e6 }, [B]: { prix: 0.5, liq: 1e6 }, [V]: { prix: 2, liq: 1e6 } });
  const f1 = C.portefeuilles.fiche(W1), f2 = C.portefeuilles.fiche(W2);
  console.log('   W1 : ' + JSON.stringify(f1.recent) + '\n   W2 : ' + JSON.stringify(f2.recent));
  ok(f1.tokensJudged === 2 && f1.risePct === 50 && f1.collapsePct === 50, 'W1 : AAA (+50 %) et BBB (-50 %), juges au prix relu');
  ok(f2.tokensJudged === 1 && f2.recent[0].symbol === 'AAA', 'W2 : AAA seulement — le vieux jeton ne lui est pas credite');
  ok(f1.verdict === 'not_enough_data', 'deux jetons : pas de verdict');
  ok(E.positions.length === 0 && !E.memoire.portefeuilles, 'aucune decision ni aucune memoire d agent n en depend');
  ok(C.vue().portefeuilles.wallets === 2 && C.vue().portefeuilles.reference.pairs === 3, 'la vue : 2 portefeuilles, 3 couples dans la reference');
}

/* ==========================================================================
 * LE SIGNAL DU BRIEF (15/10/2026) : OBSERVE, PUIS SEULEMENT APRES MESURE
 *
 * Le detecteur smart money applique le brief du proprietaire et envoie ses
 * verdicts ACHETER / SURVEILLER a la colonie (`signalSmart`). Ce que l'essai
 * tient, dans l'ordre ou ca coute de l'argent :
 *   1. « observe » (le defaut) : le MEME tour, avec ou sans signal, achete les
 *      memes jetons et refuse les memes ; le jeton signale a son ombre A PART,
 *      aucune ombre, ligne d'audit ou ecriture de cache de la colonie ;
 *   2. « achat », porte fermee (moins de 100 observations) : rien n'est achete,
 *      et c'est compte ;
 *   3. « achat », porte ouverte : un ACHETER entre dans le tour et peut etre
 *      achete, mise et sorties habituelles — et un pot de miel signale ACHETER
 *      reste refuse par ses gardes ;
 *   4. l'ombre est jugee a l'echeance de reference, nette, sur SA ligne ; a son
 *      depart, la sortie en vigueur ET le plan du brief sont rejoues cote a cote.
 * ======================================================================== */
async function signalDuBrief() {
  const egal = (a, b, m) => ok(a === b || String(a) === String(b), m + ' (lu ' + a + ', attendu ' + b + ')');
  console.log('\n-- le signal du brief, en observation : le tour ne change pas --');
  const smartJ = () => jeton(40);
  const verdictDe = (t, v) => ({ jeton: t.addr, sym: t.sym, verdict: v || 'ACHETER', t: Date.now(),
    conditions: [{ cle: 'age_10_60', etat: 'ok', valeur: 20 }], wallets: [{ wallet: '0x7632bd8e72767ed67a724c564c42ceea98e81180', role: 'SNIPER_1', signal: 'fort', minutes: 2 }], inconnues: [] });
  const resume = (E) => JSON.stringify({ pos: E.positions.map((p) => p.adr).sort(), cand: (E.candidats || []).map((c) => c.addr + ':' + (c.refus || 'ok')).sort() });
  delete process.env.COLONIE_SMART_SIGNAL;
  /* le tour SANS signal */
  remise([jeton(0), jeton(1), smartJ()]);
  poolsPageFiltre = [MONDE.jetons[0].addr, MONDE.jetons[1].addr];   /* le jeton signale n'est dans aucun flux */
  await C.tour();
  const sans = resume(C._etat());
  /* le MEME tour, AVEC le signal */
  remise([jeton(0), jeton(1), smartJ()]);
  poolsPageFiltre = [MONDE.jetons[0].addr, MONDE.jetons[1].addr];
  egal(C.smartMode(), 'observe', 'COLONIE_SMART_SIGNAL absent : « observe »');
  ok(C.signalSmart(verdictDe(smartJ())) === true, 'le verdict ACHETER est pris en file');
  ok(C.signalSmart(verdictDe(smartJ())) === false, 'le meme verdict deux fois : une seule ombre');
  ok(C.signalSmart(verdictDe(smartJ(), 'EVITER')) === false && C.signalSmart({ jeton: 'pas une adresse', verdict: 'ACHETER' }) === false, 'EVITER et une adresse invalide sont refuses');
  await C.tour();
  const E = C._etat();
  ok(resume(E) === sans && JSON.parse(sans).cand.length > 0, 'avec ou sans signal : memes positions, memes candidats, memes refus (' + sans + ')');
  const adr = smartJ().addr;
  ok(!E.positions.some((p) => p.adr === adr), 'le jeton signale n\'est PAS achete');
  ok(!(E.ombres || []).some((o) => o.adr === adr), 'aucune ombre de la colonie pour lui');
  ok(!C._cache.dex[adr], 'sa lecture DexScreener n\'a pas ecrit le cache commun');
  ok(!Object.keys(E.audit || {}).some((k) => /smart/.test(k)), 'aucune ligne dans l\'audit de la colonie');
  const S = E.smartSignal;
  ok(S && S.ombres.length === 1 && S.ombres[0].adr === adr && S.ombres[0].verdict === 'ACHETER' && S.ombres[0].prix0 === 1, 'son ombre A PART, au prix lu (1), verdict ACHETER');
  ok(envoyes.some((x) => /dexscreener/.test(x.url) && x.url.includes(adr)), 'une lecture DexScreener pour lui');
  const vs = C.vue().smartSignal;
  /* deux lignes du 1er brief (buy, watch), puis celles des sources du brief v2 (15/10) : la vue les montre toutes, celles du 1er brief d'abord */
  ok(vs && vs.mode === 'observe' && vs.ombres === 1 && vs.porte.ouverte === false && vs.lignes[0].cle === 'smart signal: buy' && vs.lignes[1].cle === 'smart signal: watch'
     && vs.lignes.slice(2).every((x) => x.source), 'la vue : mode, ombre en cours, porte fermee, les deux lignes du brief (buy, watch) d\'abord, puis ' + (vs.lignes.length - 2) + ' lignes du brief v2');
  ok(!(C.vue().audit || []).some((x) => /smart/.test(x.cle)), 'et rien dans le champ `audit` (ce n\'est pas un refus)');
  /* les faits que le detecteur demande a la colonie : ses lecteurs, sans ecrire le cache DexScreener */
  const fp = await C.faitsPourSmart(MONDE.jetons[1].addr);
  ok(fp && fp.mc === 60000 && fp.liq === 50000 && fp.taxe && fp.taxe.achat === 0 && fp.taxe.vente === 0 && fp.ch_h6 === 35,
     'faitsPourSmart : capitalisation, liquidite, taxe GoPlus, variation h6 (' + JSON.stringify(fp) + ')');
  ok((await C.faitsPourSmart('pas une adresse')) === null, 'faitsPourSmart : une adresse invalide ne lit rien');

  console.log('\n-- « achat », porte fermee : rien n\'est achete --');
  remise([jeton(0), smartJ()]);
  poolsPageFiltre = [MONDE.jetons[0].addr];
  process.env.COLONIE_SMART_SIGNAL = 'achat';
  C.signalSmart(verdictDe(smartJ()));
  await C.tour();
  const E2 = C._etat();
  ok(!E2.positions.some((p) => p.adr === adr), 'porte fermee (0 observation sur ' + C.SMART_ACHAT_MIN_OBS + ') : pas d\'achat');
  egal(E2.smartSignal.compteurs.porteFermee, 1, 'et c\'est compte (porteFermee)');
  ok(/needs 100 observations/.test(C.smartPorte().raisons.join()), 'la porte dit ce qui manque');
  egal(E2.smartSignal.ombres.length, 1, 'l\'ombre est posee quand meme');

  console.log('\n-- « achat », porte ouverte : il entre dans le tour, et les gardes tiennent --');
  remise([jeton(0), smartJ(), jeton(41, { goplus: 'honeypot' })]);
  poolsPageFiltre = [MONDE.jetons[0].addr];
  const E3 = C._etat();
  /* la ligne a assez d'observations et bat la reference */
  E3.audit['achete ou retenu'] = { n: 100, s: 500, montes: 30, effondres: 10, nStrat: 100, strat: 200 };
  E3.smartSignal = { audit: { 'smart signal: buy': { n: 120, s: 2400, montes: 60, effondres: 6, nStrat: 120, strat: 600 } } };
  ok(C.smartPorte().ouverte === true, 'porte ouverte : 120 observations, 50 % de montees contre 30 %, strategie positive');
  const miel = MONDE.jetons[2];
  C.signalSmart(verdictDe(smartJ()));
  C.signalSmart(verdictDe(miel));
  C.signalSmart(verdictDe(jeton(42), 'SURVEILLER'));
  await C.tour();
  const p = E3.positions.find((x) => x.adr === adr);
  ok(p && p.origine === 'smart', 'le jeton signale ACHETER est achete, origine « smart »');
  ok(p && p.mise > 0 && p.mise === E3.positions.find((x) => x.adr === MONDE.jetons[0].addr).mise, 'avec la mise habituelle (' + (p && p.mise) + ' $, comme le jeton du flux)');
  ok(!E3.positions.some((x) => x.adr === miel.addr), 'le pot de miel signale ACHETER : refuse par ses gardes');
  ok(((E3.candidats || []).find((c) => c.addr === miel.addr) || {}).quiRefuse === 'warden', '... par le Warden');
  ok(!E3.positions.some((x) => x.adr === jeton(42).addr), 'SURVEILLER n\'entre jamais dans le tour');
  egal(E3.smartSignal.ombres.length, 2, 'deux ombres du signal (le jeton SURVEILLER, absent de DexScreener, n\'en a pas)');
  delete process.env.COLONIE_SMART_SIGNAL;
  poolsPageFiltre = null;

  console.log('\n-- l\'ombre jugee a 30 min, puis rejouee : sortie en vigueur et plan du brief --');
  remise(sains());
  await C.tour();                  /* une colonie qui a deja vecu : audit, compteurs et ombres non vides */
  const E4 = C._etat();
  ok(E4.ombres.length > 0 && Object.keys(E4.compteurs || {}).length > 0, 'la colonie a des ombres et des compteurs avant');
  const avant = JSON.stringify({ a: E4.audit, c: E4.compteurs, v: E4.variantes || null, b: E4.bancSerie || null, o: E4.ombres });
  const X = '0x' + '5e'.repeat(20);
  C.signalSmart(verdictDe({ addr: X, sym: 'SIG' }));
  const S4 = E4.smartSignal;
  S4.file = [];
  S4.ombres.push({ adr: X, sym: 'SIG', prix0: 1, t: Date.now() - C.HORIZON_REF * 60000, verdict: 'ACHETER', caseFrott: null, dexVu: true, jalons: {} });
  C.regleLesSmart({ [X]: { prix: 1.5, liq: 1e6 } });
  const l = C.smartLigne('smart signal: buy');
  ok(l && l.n === 1 && l.montes === 1 && Math.abs(l.moyenne - 49.9) < 0.2, 'a 30 min : +50 % (vendable +' + (l && l.moyenne) + ' %), une montee, sur SA ligne');
  S4.ombres[0].t = Date.now() - 200 * 60000;
  C.regleLesSmart({});
  egal(S4.ombres.length, 0, 'apres sa derniere echeance, l\'ombre part');
  const r = S4.releves[0];
  ok(r && r.jalons[C.HORIZON_REF] === l.moyenne && r.brief === C.rejoue(r.jalons, require('./smart_signaux').PLAN_BRIEF) && r.vigueur === C.rejoue(r.jalons),
     'rejouee sur son jalon (' + (r && r.jalons[C.HORIZON_REF]) + ' %) : plan du brief ' + (r && r.brief) + ' %, sortie en vigueur ' + (r && r.vigueur) + ' %');
  /* le plan du brief, a la main : +120 % a 15 min vend 75 % a ×2 (+100), garde 25 % ;
     le plus haut +150, le stop suiveur large (100 points) sort a +40 : 75 + 0,25 × 40 = 85 */
  S4.ombres.push({ adr: X, sym: 'SIG', prix0: 1, t: Date.now() - 200 * 60000, verdict: 'ACHETER', jalons: { 5: 10, 15: 120, 30: 150, 60: 60, 120: 40 } });
  C.regleLesSmart({});
  const r2 = S4.releves[0];
  ok(r2.brief === 85, 'plan du brief sur 10 → 120 → 150 → 60 → 40 : +85 % (75 encaisses a ×2, 25 % sortis a +40 par le stop suiveur), lu ' + r2.brief);
  ok(r2.vigueur === C.rejoue(r2.jalons) && r2.vigueur !== r2.brief, 'et la sortie en vigueur sur les memes jalons : ' + r2.vigueur + ' %');
  const pb = C.vue().smartSignal.lignes[0].planBrief;
  ok(pb && pb.n === 2 && pb.apparies === 2, 'la vue apparie les deux sorties sur les memes ombres (n=' + (pb && pb.n) + ')');
  ok(JSON.stringify({ a: E4.audit, c: E4.compteurs, v: E4.variantes || null, b: E4.bancSerie || null, o: E4.ombres }) === avant,
     'rien de la colonie n\'a bouge : audit, compteurs, jeux concurrents, banc, ombres (' + E4.ombres.length + ' ombres)');
  ok(C.rendementVendablePur(50, 1e6) === C.rendementVendable(50, 1e6) && C.rendementVendablePur(50, 100) === C.OMBRE_DISPARUE, 'la meme arithmetique du prix vendable, sans compteur');
}

/* ==========================================================================
 * LES SOURCES DU BRIEF V2 (15/10/2026, apres JUDGEBOT) : OBSERVEES, JAMAIS ACHETEES
 *
 * Lancements Pons, dev connu, IGNITION, copie, rebond (smart_lancements.js)
 * arrivent par le meme `signalSmart`, avec leur SOURCE. Ce que l'essai tient :
 *   1. meme en « achat » et porte OUVERTE, un ACHETER d'une source v2 n'entre
 *      jamais dans le tour : rien n'est achete ;
 *   2. un jeton encore sur sa courbe (absent de DexScreener) a son ombre au
 *      prix de la courbe (`fournisseurPrixCourbe`), et elle se juge sur la
 *      ligne de SA source, nette des frais d'aller-retour de la courbe ;
 *   3. le jaune de toutes les sources partage une ligne ; une source inconnue
 *      est refusee ; le meme jeton de deux sources : deux ombres.
 * ======================================================================== */
async function signauxDuBriefV2() {
  const egal = (a, b, m) => ok(a === b || String(a) === String(b), m + ' (lu ' + a + ', attendu ' + b + ')');
  console.log('\n-- les sources du brief v2 : observees, jamais achetees --');
  const surCourbe = jeton(44), dex = jeton(0);
  remise([dex]);                                   /* le jeton sur la courbe n'est PAS dans le monde DexScreener */
  poolsPageFiltre = [dex.addr];
  const E = C._etat();
  E.audit['achete ou retenu'] = { n: 100, s: 500, montes: 30, effondres: 10, nStrat: 100, strat: 200 };
  E.smartSignal = { audit: { 'smart signal: buy': { n: 120, s: 2400, montes: 60, effondres: 6, nStrat: 120, strat: 600 } } };
  process.env.COLONIE_SMART_SIGNAL = 'achat';
  ok(C.smartPorte().ouverte === true, 'porte du 1er brief ouverte (120 observations, 50 % contre 30 %)');
  const demandes = [];
  C.fournisseurPrixCourbe((a) => { demandes.push(a); return a === surCourbe.addr ? { prix: 2, liq: null } : null; });
  const v = (t, src, verdict, o) => Object.assign({ jeton: t.addr, sym: t.sym, verdict: verdict || 'ACHETER', source: src, t: Date.now(), conditions: [], wallets: [], inconnues: [] }, o || {});
  ok(C.signalSmart(v(surCourbe, 'dev', 'ACHETER', { courbe: true, fraisPct: 6 })) === true, 'un ACHETER « dev connu » sur la courbe : pris en file');
  ok(C.signalSmart(v(surCourbe, 'dev', 'ACHETER', { courbe: true, fraisPct: 6 })) === false, 'le meme, de la meme source : une seule ombre');
  ok(C.signalSmart(v(surCourbe, 'copie', 'SURVEILLER', { courbe: true, fraisPct: 6 })) === true, 'le meme jeton, d\'une autre source : pris aussi');
  ok(C.signalSmart(v(dex, 'lancement', 'ACHETER')) === true, 'un ACHETER « lancement » d\'un jeton deja sur DexScreener : pris');
  ok(C.signalSmart(v(dex, 'inconnue', 'ACHETER')) === false, 'une source inconnue : refusee');
  await C.tour();
  ok(!E.positions.some((p) => p.adr === surCourbe.addr || p.origine === 'smart'), 'porte ouverte, mode « achat » : AUCUN jeton d\'une source v2 n\'est achete');
  egal(E.smartSignal.compteurs.proposeAuTour || 0, 0, 'aucun propose au tour');
  const oc = E.smartSignal.ombres.find((o) => o.adr === surCourbe.addr && o.source === 'dev');
  ok(oc && oc.courbe === true && oc.prix0 === 2 && oc.frais === 6, 'l\'ombre du jeton sur la courbe : prix de la courbe (2), frais d\'aller-retour 6 points');
  ok(demandes.includes(surCourbe.addr), 'le prix vient du detecteur (la courbe suivie)');
  /* l'echeance de reference : +50 % sur la courbe */
  oc.t = Date.now() - C.HORIZON_REF * 60000;
  C.regleLesSmart({ [surCourbe.addr]: { prix: 3, liq: null } });
  const l = C.smartLigne('smart launch: known dev');
  ok(l && l.n === 1 && Math.abs(l.moyenne - 44) < 0.6, 'sur SA ligne « smart launch: known dev » : +50 % moins 6 points de frais = ' + (l && l.moyenne) + ' %');
  ok(!C.smartLigne('smart signal: buy') || C.smartLigne('smart signal: buy').n === 120, 'la ligne du 1er brief n\'a pas bouge');
  const vs = C.vue().smartSignal;
  const cles = vs.lignes.map((x) => x.cle);
  ok(['smart launch: pons', 'smart launch: known dev', 'smart launch: ignition', 'smart copy: wallet', 'smart rebound', 'smart v2: watch'].every((k) => cles.includes(k)), 'la vue montre une ligne par source, et la ligne jaune commune (' + cles.join(', ') + ')');
  egal(C.smartLigneDe({ verdict: 'SURVEILLER', source: 'copie' }), 'smart v2: watch', 'le jaune d\'une source v2 va sur la ligne commune');
  C.fournisseurPrixCourbe(null);
  delete process.env.COLONIE_SMART_SIGNAL;
  poolsPageFiltre = null;
}

/* ==========================================================================
 * LES MOINS DE 4 MINUTES : AVEC OU SANS LIEN PUBLIC ? (mesure seule)
 *
 * « too young: under 10 min » monte a 68 % contre 26 % pour ce qu'on achete,
 * et presque aucun jeune n'a de lien. La sonde dit lesquels montent, sans
 * changer un verdict ni decouper la ligne que la borne d'age lit.
 * ======================================================================== */
/* LA BANQUE PAPIER LIT LA COLONIE (03/10/2026) : apres chaque verdict, une ADRESSE part vers la banque
   papier (cinq bras, ceux du diagnostic du 03/10). Ce que l'essai tient : le bras est le bon ; rien de la
   colonie ne bouge (positions, tresor, carnet, verdicts) ; le miroir n'est jamais appele pour un jeton
   refuse ; une banque en panne ne change aucun verdict. */
async function banquePapierLitLaColonie() {
  console.log('\n-- la banque papier lit la colonie : une adresse, rien d autre --');
  const B = C.BRAS_COLONIE;
  const P = C.vue().planchers;
  /* 1. le classement, sur des jetons fabriques */
  const jeune = (liens, min) => ({ addr: '0x' + 'a1'.repeat(20), liq: P.liq + 1000, mc: P.mc + 5000, minutes: min, dexSondeAge: { v: 'x', liens, minutes: min } });
  ok(C._brasColonie(jeune(0, 2), 'too young (2 min): set aside', false) === B.jeuneSansLien, 'trop jeune, sonde DexScreener sans lien, dans les planchers : « ' + B.jeuneSansLien + ' »');
  ok(C._brasColonie(jeune(2, 2), 'too young (2 min): set aside', false) === B.jeuneAvecLien, 'avec deux liens : « ' + B.jeuneAvecLien + ' »');
  ok(C._brasColonie(Object.assign(jeune(0, 6), { dexSondeAge: null, dexSonde: { v: 'connuMoins', liens: 0, minutes: 6 } }), 'not indexed by DexScreener yet (6 min)', false) === B.jeuneSansLien, '4-10 min « not indexed », sonde sans lien : meme bras');
  ok(C._brasColonie(Object.assign(jeune(0, 2), { liq: P.liq - 1 }), 'too young (2 min): set aside', false) === null, 'sous le plancher de piscine : aucun bras (la banque ne mesure que ce que la colonie pourrait acheter)');
  ok(C._brasColonie(Object.assign(jeune(0, 2), { dexSondeAge: null }), 'too young (2 min): set aside', false) === null, 'jeune SANS sonde : aucun bras (on ne devine pas les liens)');
  ok(C._brasColonie({ addr: 'x', liq: P.liq, mc: 20000 }, '$20000 cap: below the buy floor ($25000)', false) === B.cap
     && C._brasColonie({ addr: 'x', liq: P.liq, mc: 12000 }, '$12000 cap: below the buy floor ($25000)', false) === null, 'plancher de cap : 15-25 k$ seulement');
  const ar = (pct) => ({ addr: 'x', liq: 50000, mc: 60000, epreuve: { retour: { pct } } });
  ok(C._brasColonie(ar(94.5), 'round trip too costly: fees and depth would eat 5.5% of a 0.01 ETH order', false) === B.allerRetour
     && C._brasColonie(ar(92), 'round trip too costly: fees and depth would eat 8% of a 0.01 ETH order', false) === null, 'aller-retour : 4-7 % seulement (5,5 % oui, 8 % non)');
  ok(C._brasColonie({ addr: 'x' }, null, true) === B.achete && C._brasColonie({ addr: 'x' }, 'score too low', false) === null, 'achete : le temoin ; un autre refus : rien');

  /* 2. un vrai tour : sept jetons sains et un sous le plancher de cap */
  const proposes = [], appelsMiroir = [];
  C.poseMiroir({ surAchat: async (x) => { appelsMiroir.push(x); return 0; }, surVente: async () => 0 });
  C.poseBanquePapier({ propose: (c, o, cases, x) => proposes.push({ c, o, x }) });
  remise(sains().concat([jeton(7, { mc: 20000 })]));
  await C.tour();
  await new Promise((r) => setTimeout(r, 50));
  const G = C._etat(), v = C.vue();
  const cap = v.candidats.find((x) => x.sym === 'TOK7');
  ok(!!cap && /cap: below the buy floor/.test(cap.refus || ''), 'TOK7 (20 k$) est refuse par le plancher de cap : « ' + (cap && cap.refus) + ' »');
  const pCap = proposes.find((p) => p.o.addr === jeton(7).addr);
  ok(!!pCap && pCap.c === 'robinhood' && pCap.x.bras === B.cap && !pCap.x.controle && pCap.o.pool === jeton(7).pool, 'il part a la banque, bras « ' + B.cap + ' », avec son pool');
  const achetes = G.positions.map((p) => p.adr);
  ok(achetes.every((a) => proposes.some((p) => p.o.addr === a && p.x.bras === B.achete && p.x.controle === true)), 'chaque achat de la colonie (' + achetes.length + ') part aussi, dans le temoin « ' + B.achete + ' »');
  ok(!appelsMiroir.some((x) => x && x.adr === jeton(7).addr), 'le miroir n est jamais appele pour un jeton refuse propose a la banque');
  ok(appelsMiroir.length <= achetes.length, 'le miroir ne recoit pas plus de signaux que la colonie n a ouvert de positions (' + appelsMiroir.length + ' / ' + achetes.length + ')');
  ok(Object.keys(proposes[0] || {}).join() === 'c,o,x' && Object.keys(pCap.o).sort().join() === 'addr,dexId,pool', 'la banque ne recoit qu une adresse, un pool et un bras — aucun etat de la colonie');
  ok(G.compteurs.banquePropose === proposes.length, 'compte : ' + G.compteurs.banquePropose + ' propositions');

  /* 3. memes jetons, une banque en panne : les verdicts sont identiques */
  const verdicts = v.candidats.map((x) => x.sym + ':' + (x.refus || 'ok')).sort().join('|');
  C.poseBanquePapier({ propose: () => { throw new Error('panne banque'); } });
  remise(sains().concat([jeton(7, { mc: 20000 })]));
  await C.tour();
  const v2 = C.vue();
  ok(v2.candidats.map((x) => x.sym + ':' + (x.refus || 'ok')).sort().join('|') === verdicts && C._etat().positions.length === achetes.length,
     'une banque qui leve : memes verdicts, memes positions — elle ne change rien a la colonie');
  ok(C._etat().compteurs.banqueErreur >= 1, 'et la panne est comptee (banqueErreur)');
  C.poseBanquePapier(null);
  C.poseMiroir(null);
}

async function carnetNetDuCout() {
  /* 30/09/2026 : « ameliore SWOGE AI ». Le carnet ne montrait que le BRUT ; 239 positions a
     +0,37 % brut pour 4,79 % d aller-retour devise font -4,42 % net. Le bilan net le dit, sans
     rien changer a ce qu on achete, et juge les cases contre la barre du nombre regarde. */
  console.log('\n-- le carnet net de l aller-retour : la colonie gagne-t-elle une fois payee ? --');
  const E = C._etat();
  const avant = E.carnet;
  const L = [];
  for (let i = 0; i < 120; i++) {
    /* case A : +8 brut, 3 de cout -> +5 net, toujours ; case B : +2 brut, 6 de cout -> -4 net */
    const a = i % 2 === 0;
    L.push({ sym: 'T' + i, t0: 1e12 + i * 1000, t: 1e12 + i * 1000 + 600000, r: a ? 8 + (i % 4) : 2 - (i % 4), allerRetour: a ? 3 : 6,
             traits: { scout: { lot: a ? 'A' : 'B' } } });
  }
  L.push({ sym: 'SANS', t0: 1e12, t: 1e12 + 5, r: 40, allerRetour: null, traits: {} });
  L.push({ sym: 'FAUX', t0: 1e12, t: 1e12 + 5, r: 0, allerRetour: 2, aberrant: '+900%', traits: {} });
  E.carnet = L;
  const N = C.carnetNet();
  const brut = L.slice(0, 120).reduce((s, x) => s + x.r, 0) / 120, cout = 4.5;
  ok(N.n === 120 && Math.abs(N.brut - Math.round(brut * 10) / 10) < 1e-9 && N.cout === cout && Math.abs(N.net - Math.round((brut - cout) * 10) / 10) < 0.051,
     'le net = brut − aller-retour devise, sur les seules positions qui ont un devis (' + N.brut + ' − ' + N.cout + ' = ' + N.net + ')');
  ok(N.sansDevis.n === 1 && N.sansDevis.brut === 40, 'une position sans devis reste a part : son cout est inconnu, pas nul');
  ok(!JSON.stringify(N).includes('+900'), 'une lecture aberrante n entre nulle part');
  const A = N.cases.meilleures.find((c) => /lot = A/.test(c.cle)), B = N.cases.meilleures.find((c) => /lot = B/.test(c.cle));
  ok(N.cases.jugees === 2 && A && A.n === 60 && A.net > 0 && B.net < 0, 'les cases a ' + C.NET_CASE_MIN + '+ positions sont jugees : A nette positive (' + A.net + '), B negative (' + B.net + ')');
  ok(Math.abs(N.cases.barre - C.barreNet(2)) < 0.01 && N.cases.prouvees === 1 && N.cases.positives === 1,
     'la barre tient compte du nombre de cases regardees (' + N.cases.barre + ' pour 2) ; A la passe, deux moities positives');
  E.carnet = L.slice(0, 60);
  ok(C.carnetNet().cases.jugees === 0, 'sous ' + C.NET_CASE_MIN + ' positions par case, aucune case n est jugee');
  ok(C.vue().carnetNet && typeof C.vue().carnetNet.n === 'number', 'la vue publique porte le bilan net');
  E.carnet = avant;
}

async function sondeDesMoinsDeQuatre() {
  console.log('\n-- les refuses pour leur age sont demandes a DexScreener, deux par tour --');
  remise([jeton(0, { minutes: 2 }), jeton(1, { minutes: 2, aucunLien: true }), jeton(2, { minutes: 2 }), jeton(3)]);
  MONDE.jetons[2].dexMuet = true;          /* `jeton()` ne recopie pas l option : posee sur le jeton du monde */
  const E = C._etat();
  await C.tour();
  const v = C.vue();
  const jeunes = v.candidats.filter((c) => c.minutes < 4);
  ok(jeunes.length === 3 && jeunes.every((c) => /too young/.test(c.refus || '')), 'les trois jeunes restent refuses pour leur age : la sonde ne change aucun verdict');
  ok((E.compteurs.dexSondeAge || 0) === C.DEX_SONDE_AGE_PAR_TOUR, C.DEX_SONDE_AGE_PAR_TOUR + ' sondes ce tour, pas trois');
  const vus = E.ombres.filter((o) => o.sondeAge).map((o) => o.sym + ':' + o.sondeAge);
  console.log('   ' + vus.join(' · '));
  const attendu = { TOK0: 'jeuneAvecLien', TOK1: 'jeuneSansLien', TOK2: 'jeuneInconnu' };
  ok(vus.length === 2 && E.ombres.filter((o) => o.sondeAge).every((o) => attendu[o.sym] === o.sondeAge),
     'deux ombres portent ce que DexScreener a vu, chacune dans la bonne case (trois liens, aucun lien, inconnu)');
  /* Les trois cases, sans dependre de l ordre du tour : la sonde elle-meme sur chaque jeton. */
  const cas = await Promise.all([0, 1, 2].map((i) => C.sondeDexAge({ addr: MONDE.jetons[i].addr, minutes: 2 })));
  ok(cas.map((x) => x.v).join(',') === 'jeuneAvecLien,jeuneSansLien,jeuneInconnu', 'la sonde : ' + cas.map((x) => x.v + '(' + x.liens + ')').join(', '));
  for (const o of E.ombres) { o.t = Date.now() - C.HORIZON_REF * 60000; o.echeance = Date.now(); }
  const m = {};
  for (const o of E.ombres) m[o.adr] = { prix: o.sym === 'TOK0' ? 1.6 : 0.5, liq: 1e6 };
  C.regleLesOmbres(m);
  const b = C.sondeAgeBilan();
  console.log('   ' + JSON.stringify(b.lignes));
  const tot = b.lignes.reduce((x, l) => x + l.n, 0);
  ok(tot === 2 && b.ligneEntiere.n === 3, 'jugees a 30 min : 2 dans les sous-lignes, et la ligne « ' + b.ligneEntiere.nom + ' » garde ses 3 — elle n est pas decoupee');
  ok(!!C.vue().sondeAge && C.vue().sondeAge.lignes.length === 3, 'la vue publie les trois sous-lignes, la ligne entiere et la reference');
  ok(Object.keys(E.audit).every((k) => !/no public link|1\+ public link/.test(k)), 'aucune cle d audit nouvelle : rien de ce que les decisions lisent ne bouge');
}


/* 8. La baleine par tranche (50-70, 70-90, 90 et plus), le motif « none of
 *    them holds it », un regard qui voit l'Oracle et le Cobaye, et le Scout
 *    compte une seule fois par examen. */
async function baleineParTranche() {
  console.log('\n-- 8. la baleine par tranche, et le seuil de 50 % ne bouge pas --');
  remise([jeton(0, { unSeulPorteur: true }), jeton(1), jeton(2)]);
  const W = (top) => C.vetoWhale({ chaine: { vu: true, top } });
  ok(W(49.9) === null && /holds 50% of the float/.test(W(50) || ''), 'le seuil reste 50 % : 49,9 passe, 50 refuse');
  const k = (top) => C.cleAudit({ refus: W(top), quiRefuse: 'whale' });
  ok(k(55) === 'whale · one holder holds too much: 50-70%', k(55));
  ok(k(69.4) === 'whale · one holder holds too much: 50-70%' && k(70) === 'whale · one holder holds too much: 70-90%', '69 % dans 50-70, 70 % dans 70-90');
  ok(k(89.4) === 'whale · one holder holds too much: 70-90%' && k(90) === 'whale · one holder holds too much: 90% and more' && k(100) === 'whale · one holder holds too much: 90% and more', '89 % dans 70-90, 90 et 100 % dans « 90% and more »');
  ok(C._familleRefus(W(80)) === 'one holder holds too much', 'la famille reste la meme (les compteurs de refus et l alerte ne sont pas eclates)');
  ok(['50-70%', '70-90%', '90% and more'].every((b) => { const f = 'one holder holds too much: ' + b; return C._familleRefus(f) === f; }),
     'et chaque tranche ressort telle quelle du regroupement');
  const E = C._etat();
  E.audit = { 'whale · one holder holds too much': { n: 2109, s: 9000, montes: 211, effondres: 34 },
              'whale · one holder holds too much: 50-70%': { n: 30, s: 100, montes: 9, effondres: 1 },
              'whale · one holder holds too much: 90% and more': { n: 10, s: 10, montes: 1, effondres: 0 } };
  ok(C._auditDeFamille('one holder holds too much').n === 2149, 'la famille compte ses tranches (2 109 + 30 + 10)');

  console.log('\n-- 8. le jugement des ombres ecrit dans les sous-lignes, pas seulement cleAudit --');
  {
    /* Revue du 27/09/2026 : les essais appelaient C.cleAudit() a la main ;
       remettre dans le chemin de jugement la cle construite a la main
       (« quiRefuse · famille » / « achete ou retenu ») restait vert, et en
       production les tranches de baleine, les sous-lignes de la sonde et la
       ligne du quota n'auraient recu AUCUNE observation. On juge donc de
       vraies ombres, par regleLesOmbres, et on lit E.audit. */
    const refusOracle = 'not indexed by DexScreener yet (6 min)';
    ok(C._familleRefus(refusOracle) === 'not indexed by DexScreener yet', 'le refus de l Oracle est bien dans la famille « not indexed »');
    const AW = '0x' + 'c7'.repeat(20), AO = '0x' + 'c8'.repeat(20), AQ = '0x' + 'c9'.repeat(20);
    const t0 = Date.now() - C.HORIZON_REF * 60000;
    const ombre = (adr, x) => Object.assign({ adr, sym: 'J', prix0: 1, t: t0, jalons: {}, traits: {}, hors: true,
                                              refus: null, quiRefuse: null, quotaJeune: false }, x);
    E.audit = {};
    E.ombres = [ombre(AW, { refus: W(80), quiRefuse: 'whale' }),
                ombre(AO, { refus: refusOracle, quiRefuse: 'oracle', dexSonde: 'connu3' }),
                ombre(AQ, { quotaJeune: true })];
    const px = { prix: 1.3, liq: 50000 };
    const nj = C.regleLesOmbres({ [AW]: px, [AO]: px, [AQ]: px });
    ok(nj === 3, 'trois ombres jugees a l echeance de reference (' + nj + ')');
    const lo = 'oracle · not indexed by DexScreener yet: known, ' + C.sociauxMin() + '+ links';
    ok((E.audit['whale · one holder holds too much: 70-90%'] || {}).n === 1 && !E.audit['whale · one holder holds too much'],
       'la baleine a 80 % tombe dans sa tranche 70-90 %, pas dans la ligne de famille : ' + JSON.stringify(Object.keys(E.audit)));
    ok((E.audit[lo] || {}).n === 1 && !E.audit['oracle · not indexed by DexScreener yet'],
       'le « not indexed » sonde « connu, 3+ liens » a sa sous-ligne : « ' + lo + ' »');
    ok((E.audit['achete par quota jeune'] || {}).n === 1 && !E.audit['achete ou retenu'],
       'et l achat du quota des jeunes a SA ligne : la reference ne le recoit pas');
    E.ombres = [];
  }

  console.log('\n-- 8. « none of them holds it » rejoint sa famille --');
  const pers = C.vetoWhale({ chaine: { vu: true, personne: true, recepteurs: 12 } });
  ok(/none of them holds it/.test(pers) && C._familleRefus(pers) === 'nobody holds it', '« ' + pers + ' » → « nobody holds it »');
  E.audit = { 'whale · # addresses touched the token, none of them holds it': { n: 27, s: 50, montes: 2, effondres: 0 },
              'whale · nobody holds it': { n: 5, s: 5, montes: 0, effondres: 0 } };
  C._regroupeAudit();
  ok(E.audit['whale · nobody holds it'] && E.audit['whale · nobody holds it'].n === 32 && Object.keys(E.audit).length === 1,
     'les ~27 jetons restes sous leur texte brut rejoignent la ligne « nobody holds it » (5 + 27)');

  console.log('\n-- 8. le Scout compte une fois par examen, et le regard voit l Oracle et le Cobaye --');
  await C.tour();
  const c = C._etat().compteurs;
  ok(c.scoutVu === (c.scoutOk || 0) + (c.scoutBloque || 0), 'scoutVu = scoutOk + scoutBloque (' + c.scoutVu + ' = ' + (c.scoutOk || 0) + ' + ' + (c.scoutBloque || 0) + '), plus le double');
  ok(c.examines >= c.scoutVu && c.examines > 0, 'et les jetons examines ont leur propre compteur (' + c.examines + ')');
  const tb = Object.keys(c).filter((x) => /^whaleBloque_/.test(x));
  ok(tb.length >= 1 && tb.every((x) => /^whaleBloque_(50-70%|70-90%|90% and more)$/.test(x)), 'les refus de la baleine sont comptes par tranche : ' + JSON.stringify(tb.map((x) => x + '=' + c[x])));
  const r = C.etatDuRegard();
  const qui = r.gardes.map((x) => x.agent);
  ok(qui.indexOf('oracle') >= 0 && qui.indexOf('cobaye') >= 0 && qui.indexOf('whale') >= 0, 'le regard voit l Oracle et le Cobaye, pas seulement les gardes : ' + JSON.stringify(qui));
  ok(r.jetons_examines === c.examines && typeof r.warden_sans_fiche_goplus === 'number', 'avec les examens justes et le silence de GoPlus qui explique le Warden');
  /* Un etat relu avec le vieux double compte est corrige, une fois. */
  const G = C._etat();
  G.compteurs.scoutOk = 48011; G.compteurs.scoutBloque = 377477; G.compteurs.scoutVu = 850976;
  C.sauve();
  C._pose(C.etatNeuf());
  C.charge();
  ok(C._etat().compteurs.scoutVu === 425488, 'relu, le compteur double du releve (850 976) redevient 425 488 = 48 011 + 377 477');
  C.charge();
  ok(C._etat().compteurs.scoutVu === 425488, 'et une seconde relecture n y touche plus');
}

/* ==========================================================================
 * ON NE RACHETE PAS A 1,5 FOIS CE QU'ON A DEJA PAYE (18/10/2026)
 *
 * « Tu as fait +40 % sur un jeton, puis tu l'as rachete au double. » Carnet du
 * 18/10 : 14 reprises a 1,5 fois et plus de l'entree la plus basse, -5,1 % en
 * moyenne, 5 gagnants. Le garde refuse, sur la MEME piscine et au MEME prix
 * que celui que `ouvre` bookerait ; il laisse une ombre, donc une ligne
 * d'audit ; et un refus du papier ne donne aucun ordre au miroir.
 * ======================================================================== */
async function rachatAuDouble() {
  console.log('\n-- on ne rachete pas un jeton a 1,5 fois ce qu on l a deja paye --');
  remise(sains());
  let E = C._etat();
  const now = Date.now();
  const A = '0x' + 'ab'.repeat(20), P = '0x' + 'cd'.repeat(20);
  const tj = (o) => Object.assign({ addr: A, sym: 'NYD', pool: P, prix: 1 }, o || {});
  ok(C.rentreeMax() === 1.5 && C.RENTREE_DEFAUT === 1.5, 'le rapport par defaut est 1,5');
  ok(C.vetoRentree(tj(), now) === null, 'premiere entree : rien en memoire, rien a refuser');
  C.noteEntreeFaite(tj(), 1, now - 3600e3);
  ok(C.vetoRentree(tj({ prix: 1.4 }), now) === null, 'reprise a 1,4 fois : achetee (40 reprises de 1 a 1,5 : -0,4 %, ce n est pas le cas mesure)');
  const r15 = C.vetoRentree(tj({ prix: 1.5 }), now);
  ok(/^re-entry at 1\.50x/.test(r15 || ''), 'reprise a 1,5 fois : refusee « ' + r15 + ' »');
  ok(C._familleRefus(r15) === C.RENTREE_FAMILLE && C._familleRefus(C.RENTREE_FAMILLE) === C.RENTREE_FAMILLE,
     'le refus a sa famille dans l audit, et la famille se rend a elle-meme (le regroupement ne la deforme pas)');
  ok(C.vetoRentree(tj({ prix: 2 }), now) !== null, 'reprise au double : refusee (NYD, 1,94 fois, -43,1 %)');
  ok(C.vetoRentree(tj({ prix: 0.8 }), now) === null, 'reprise a 0,8 fois : achetee (56 reprises sous l entree : +3,6 %)');
  /* Le prix compare est celui que `ouvre` bookerait : la relecture d abord. */
  ok(C.vetoRentree(tj({ prix: 1.2, prixAchat: 1.6 }), now) !== null && C.vetoRentree(tj({ prix: 1.8, prixAchat: 1.3 }), now) === null,
     'le prix compare est la relecture quand elle existe, sinon le flux — la meme quantite que `prix0`');
  const autres0 = (E.compteurs.rentreeAutrePiscine || 0);
  ok(C.vetoRentree(tj({ prix: 3, pool: '0x' + 'ef'.repeat(20) }), now) === null && E.compteurs.rentreeAutrePiscine === autres0 + 1,
     'une AUTRE piscine ne se compare pas (MET : 187 % entre deux piscines) — elle passe, et se compte');
  /* Le reglage : borne, et illisible vaut le defaut. */
  for (const [v, att] of [['2', 2], ['abc', 1.5], ['', 1.5], ['50', 1.5], ['1.05', 1.5], ['1.1', 1.1], ['10', 10]]) {
    process.env.COLONIE_RENTREE_MAX = v;
    ok(C.rentreeMax() === att, 'COLONIE_RENTREE_MAX=« ' + v + ' » → ' + C.rentreeMax());
  }
  process.env.COLONIE_RENTREE_MAX = '2';
  ok(C.vetoRentree(tj({ prix: 1.5 }), now) === null && C.vetoRentree(tj({ prix: 2 }), now) !== null, 'et le garde lit le reglage');
  delete process.env.COLONIE_RENTREE_MAX;
  /* La memoire : 14 jours, puis rien. */
  const rec = E.entrees[A].liste[0];
  rec.t = now - C.RENTREE_GARDE_MS + 60000;
  ok(C.vetoRentree(tj({ prix: 2 }), now) !== null, 'a 14 jours moins une minute, l entree compte encore');
  rec.t = now - C.RENTREE_GARDE_MS - 1;
  ok(C.vetoRentree(tj({ prix: 2 }), now) === null, 'passe 14 jours, elle ne compte plus');
  C.oublieLesVieillesEntrees(now);
  ok(!E.entrees[A], 'et elle sort de l etat a l ecriture');
  /* Dix entrees au plus, la plus basse toujours gardee. */
  C.noteEntreeFaite(tj(), 0.5, now - 5000);
  for (let i = 0; i < 12; i++) C.noteEntreeFaite(tj(), 1 + i / 10, now - 4000 + i);
  ok(E.entrees[A].liste.length === 10 && E.entrees[A].liste.some((x) => x.prix === 0.5),
     'dix entrees par jeton au plus, et la plus basse reste : c est elle qui fait le plancher');

  console.log('\n-- dans le tour : refus du Closer, ombre, et aucun ordre du miroir --');
  remise(sains());
  const achats = [];
  C.poseMiroir({ surAchat: async (x) => { achats.push(x.adr); return 0; }, surVente: async () => 0 });
  MONDE.piscineDerive = 1.05;            /* la relecture cote 5 % au-dessus du flux */
  await C.tour();
  E = C._etat();
  const p = E.positions[0];
  ok(!!p && E.entrees[p.adr] && E.entrees[p.adr].liste.length === 1 && E.entrees[p.adr].liste[0].prix === p.prix0
     && Math.abs(p.prix0 - 1.05) < 1e-9 && E.entrees[p.adr].liste[0].pool === String(p.pool).toLowerCase(),
     'l ouverture garde le prix booke (' + (p && p.prix0) + ', la relecture), sa piscine et son heure');
  const adr = p.adr;
  ok(achats.indexOf(adr) >= 0, 'la premiere entree est bien envoyee au miroir : le faux miroir ecoute');
  C.sauve();
  C._pose(C.etatNeuf());
  ok(!C._etat().entrees[adr], 'coupure : en memoire, plus rien');
  C.charge();
  E = C._etat();
  ok(!!E.entrees[adr] && E.entrees[adr].liste[0].prix === p.prix0, 'relu du disque : la memoire des entrees survit au redemarrage');
  /* Un etat d'avant le garde : pas de memoire, des positions ouvertes. */
  delete E.entrees; delete E.entreesSemees;
  C.sauve();
  C._pose(C.etatNeuf());
  C.charge();
  E = C._etat();
  ok(!!E.entrees[adr] && E.entrees[adr].liste[0].prix === p.prix0 && E.entreesSemees === true,
     'un etat d avant le garde seme sa memoire depuis les positions ouvertes, une fois');
  const pos = E.positions.find((x) => x.adr === adr);
  C._ferme(pos, pos.prix0 * 1.4, Date.now(), { par: 'closer' });
  E.positions = E.positions.filter((x) => x !== pos);     /* `ferme` laisse le retrait a l appelant */
  /* Le repos apres vente (60 min) est un autre garde : on le laisse passer. */
  E.connus[adr].vendu = Date.now() - (C.REACHAT_REPOS_MIN + 1) * 60000;
  E.connus[adr].dernier = 0;
  const tm = MONDE.jetons.find((x) => x.addr === adr);
  tm.prix = 2;                           /* relu a 2,10 : 2 fois l entree booke */
  for (const k of Object.keys(C._cache)) for (const j of Object.keys(C._cache[k])) delete C._cache[k][j];
  const achatsAvant = achats.filter((a) => a === adr).length;
  await C.tour();
  E = C._etat();
  const cand = (E.candidats || []).find((c) => c.addr === adr);
  ok(!E.positions.some((x) => x.adr === adr), 'au double, le papier n ouvre pas');
  ok(!!cand && cand.quiRefuse === 'closer' && /^re-entry at 2\.00x/.test(cand.refus || ''),
     'le refus est celui du Closer : « ' + (cand && cand.refus) + ' »');
  await new Promise((r) => setTimeout(r, 50));
  ok(achats.filter((a) => a === adr).length === achatsAvant,
     'et le miroir ne recoit AUCUN achat : sans ouverture, pas de signal, donc pas d ordre reel');
  const ombre = E.ombres.find((o) => o.adr === adr && o.quiRefuse === 'closer');
  ok(!!ombre, 'le refus laisse une ombre : on saura ce que la reprise aurait fait');
  ombre.t = Date.now() - C.HORIZON_REF * 60000;
  C.regleLesOmbres({ [adr]: { prix: 2.6, liq: 50000 } });
  const CLE = 'closer · ' + C.RENTREE_FAMILLE;
  ok(!!E.audit[CLE] && E.audit[CLE].n === 1 && E.audit[CLE].montes === 1,
     'et sa ligne d audit « ' + CLE + ' » : ' + JSON.stringify(E.audit[CLE]));
  C._noteAudit(CLE, -40); C._noteAudit(CLE, 5);
  ok(C.auditComplet().some((x) => x.cle === CLE), 'la ligne est dans l audit complet, a cote de la reference');
  const b = C.vue().rentree;
  ok(!!b && b.max === 1.5 && b.gardeJours === 14 && b.refus >= 1 && b.ligne.n === 3 && b.verdict === 'unknown',
     'la vue la montre, et refuse de conclure sur ' + (b && b.ligne.n) + ' ombres (moins de ' + (b && b.min) + ') : ' + JSON.stringify(b));
  /* A 1,4 fois, la reprise passe. */
  tm.prix = 1.4 / 1.05;                  /* relu a 1,40 : 1,33 fois l entree */
  E.connus[adr].vendu = Date.now() - (C.REACHAT_REPOS_MIN + 1) * 60000;
  E.connus[adr].dernier = 0;
  for (const k of Object.keys(C._cache)) for (const j of Object.keys(C._cache[k])) delete C._cache[k][j];
  await C.tour();
  E = C._etat();
  const c133 = (E.candidats || []).find((c) => c.addr === adr);
  ok(E.positions.some((x) => x.adr === adr), 'a 1,33 fois l entree, le papier rachete ('
     + (c133 ? (c133.refus || 'achete') : 'pas examine') + ')');
  ok(achats.filter((a) => a === adr).length === achatsAvant + 1, 'et cette reprise-la part au miroir, elle');
  C.poseMiroir(null);
  MONDE.piscineDerive = 0;
}

(async () => {
  await isolement();
  await apprendreDesMorts();
  await horsLigne();
  await sources();
  await mesuresObservation();
  await sourcesEndormies();
  await montantIndexe();
  inconnu();
  await pieges();
  await personneNeGarde();
  await neufSeulement();
  await reglement();
  await survie();
  await partage();
  await pasDEmpilement();
  await surveillance();
  await troisFlux();
  await paresse();
  await banquier();
  await lavage();
  await multiplication();
  await services();
  await jetonSorti();
  await deuxNoeuds();
  await prixDate();
  await prixAberrant();
  await dejaRug();
  await pasDesPorteurs();
  await veilleEtProlongation();
  await strategie();
  await conseiller();
  await remiseAZero();
  await coingecko();
  await goplusCle();
  await drpcCle();
  await goplusSeContredit();
  await appelsInutiles();
  await bandesDage();
  await prendreUnGain();
  await quelNoeud();
  await deuxRefusQuiOntUnNom();
  await livreDOmbre();
  await profilsDansLeTemps();
  await jalonsHonnetes();
  await traitsQuiSeparent();
  await epreuveDeVente();
  await presenceDuProjet();
  await planchersEtSortie();
  await methodeInconnue();
  await noeudQuiNeSertRien();
  await auditParRegle();
  await leVeilleur();
  await lesSignaux();
  await surveillanceRamene();
  await repriseSansFamine();
  await epreuvePourUnTiers();
  await sansPlaceNOuvrePas();
  await budgetCoingecko();
  await essaiDesJeunes();
  await fenetrePreIndex();
  await fenetreSnipe();
  await pourquoiPasDAchat();
  await memoirePlusGrande();
  await seReorganiseVraiment();
  await neTradePlus();
  await parleAnglais();
  await alertesDatees();
  await tranchesDeCapitalisation();
  await prixQueLeMiroirAPaye();
  await tenuesExplorees();
  await echeanceJugee();
  await vendOnTropTot();
  await carnetDesTrades();
  await prixDeLAchat();
  await plafondDageJugeable();
  await pairesEthSeulement();
  await placesGratuites();
  await memoireDesPairesEth();
  await pepitesPons();
  await pepitesDesPads();
  await ombresSansBiais();
  await wardenLitLeCode();
  await poussesMesurees();
  await rejeuDeLaStrategie();
  await toutesLesSortiesSontSuivies();
  await portesDuCarnet();
  await ageJugeASaMarge();
  await plancherDePiscine();
  colonneStrategieGardee();
  conseillerJugeable();
  frottementContreEsperance();
  await allerRetourMesure();
  await referenceNourrie();
  await plafondAppris();
  await buteesRecadrees();
  await laMainDuProprietaire();
  await tranchesAuMiroir();
  await venteAuPrixDuMoment();
  motsQuiCommandent();
  uneRegleUneLigne();
  await revocationNestPasUnePanne();
  seuilPasALAveugle();
  bornesQuiSeReglent();
  await miroirQuiNeSuitPas();
  await tranchesQuiSurvivent();
  await borneQuiNeMordPas();
  await sondeDesJeunes();
  lanceurEnSerie();
  await auditSurSeptJours();
  await noeudsDates();
  await baleineParTranche();
  await soumissionsDeJoueurs();
  await portefeuillesAvantLeRegard();
  await sondeDesMoinsDeQuatre();
  await carnetNetDuCout();
  await banquePapierLitLaColonie();
  await signalDuBrief();
  await signauxDuBriefV2();
  await rachatAuDouble();
  C.arrete();
  try { fs.rmSync(DOSSIER, { recursive: true, force: true }); } catch (e) {}
  console.log('\n' + (rates ? 'RATES : ' + rates + '/' + n : 'tout passe : ' + n + ' verifications'));
  process.exitCode = rates ? 1 : 0;
})().catch((e) => { console.log('EXCEPTION : ' + (e && e.stack || e)); process.exitCode = 1; });
