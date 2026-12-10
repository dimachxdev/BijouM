console.log('KAYOR · supabase.js', '2026-10-21b');
/**
 * KAYOR — Couche Supabase
 * Architecture : App → Supabase → Realtime → App
 */

const SUPABASE_URL = 'https://yflvtquowzvghwxyvuah.supabase.co';
const SUPABASE_KEY = 'sb_publishable_3EBGFxeT8B8cys54IZj3Nw_ZTS-4ZR1';

/**
 * En-têtes de requête — reconstruits à chaque appel.
 *
 * Avant : objet constant portant `Bearer <clé publiable>`, donc toutes les
 * requêtes arrivaient en tant que rôle `anon`. C'est ce qui obligeait à
 * désactiver RLS pour que l'application fonctionne.
 *
 * Maintenant : on envoie le JWT de la session. PostgreSQL identifie
 * l'utilisateur, en déduit son organisation et applique les policies.
 * Sans session, on retombe sur la clé publiable — utile tant que les
 * migrations 002/003 ne sont pas appliquées.
 */
function H(extra) {
  var h;
  if (typeof Auth !== 'undefined' && Auth.connecte()) {
    h = Auth.enTetes();
  } else {
    h = {
      'Content-Type':  'application/json',
      'apikey':        SUPABASE_KEY,
      'Authorization': 'Bearer ' + SUPABASE_KEY
    };
  }
  h['Prefer'] = 'return=representation';
  if (extra) Object.assign(h, extra);
  return h;
}

// ============================================
// API DE BASE
// ============================================
// Fetch avec timeout (ms) pour éviter les blocages sur projet dormant
function _fetchTimeout(url, opts, ms) {
  ms = ms || 12000;
  var ctrl = new AbortController();
  var tid = setTimeout(function(){ ctrl.abort(); }, ms);
  return fetch(url, Object.assign({}, opts, { signal: ctrl.signal }))
    .finally(function(){ clearTimeout(tid); });
}

/**
 * Les six tables écrites en direct par PostgREST portent `cle_geste` et son
 * index unique (migration 032). Les autres ne l'ont pas : y envoyer la
 * colonne ferait échouer l'écriture sur une colonne inconnue.
 *
 * Ajouter une table ici impose de lui ajouter la colonne ET l'index, pas
 * seulement la ligne de cette liste.
 */
const _TABLES_CLE_GESTE = ['ventes', 'decaissements', 'sorties',
                           'reprises', 'clients', 'bijoux_arrhes'];

/**
 * Traduit le refus de l'index unique en phrase lisible.
 *
 * Quand une même clé de geste revient sur une ligne neuve, PostgreSQL lève
 * 23505. Ce n'est pas une panne : c'est le serveur qui refuse d'enregistrer
 * deux fois ce que la personne n'a fait qu'une fois. Le dire ainsi, plutôt
 * que « 409 — duplicate key value violates unique constraint ».
 */
function _refusDoublon(txt) {
  return txt && txt.indexOf('cle_geste') !== -1;
}

const _supa = {
  // `colonnes` permet de restreindre la projection. Nécessaire pour `clients`,
  // dont la colonne `pin_hash` n'est lisible par personne : un `select=*`
  // échouerait sur un refus de privilège.
  async select(table, filters, colonnes) {
    var url = SUPABASE_URL + '/rest/v1/' + table + '?select=' + (colonnes || '*');
    if (filters) url += '&' + filters;
    var r = await _fetchTimeout(url, { headers: H() });
    if (!r.ok) throw new Error('SELECT ' + table + ': ' + r.status + ' ' + await r.text());
    return r.json();
  },
  async upsert(table, data) {
    var rows = Array.isArray(data) ? data : [data];

    // Les clés primaires sont (organisation_id, id) depuis le passage
    // multi-boutique. PostgREST déduit de la clé primaire la cible de fusion
    // d'un upsert : sans `organisation_id` dans le corps, il ne peut pas la
    // construire et l'écriture échoue. On l'injecte ici, une fois pour toutes,
    // plutôt que dans la trentaine de fonctions d'écriture.
    if (typeof Auth !== 'undefined' && Auth.orgId()) {
      rows = rows.map(function (row) {
        return row.organisation_id ? row
                                   : Object.assign({}, row, { organisation_id: Auth.orgId() });
      });
    }

    // La clé du geste en cours, par le même chemin et pour la même raison que
    // `organisation_id` : centralisée ici plutôt que recopiée dans la
    // trentaine de fonctions d'écriture. Hors geste elle est nulle, et
    // l'écriture part sans clé — comme avant la migration 032.
    var cle = (typeof Verrou !== 'undefined') ? Verrou.cleCourante() : null;
    if (cle && _TABLES_CLE_GESTE.indexOf(table) !== -1) {
      rows = rows.map(function (row) {
        return row.cle_geste ? row : Object.assign({}, row, { cle_geste: cle });
      });
    }

    return Verrou.requete('ecriture ' + table, async function () {
      var r = await fetch(SUPABASE_URL + '/rest/v1/' + table, {
        method:  'POST',
        headers: H({ 'Prefer': 'resolution=merge-duplicates,return=representation' }),
        body:    JSON.stringify(rows)
      });
      if (!r.ok) {
        var txt = await r.text();
        if (_refusDoublon(txt)) {
          throw new Error('Ce geste a déjà été enregistré. '
                        + 'Rafraîchissez la liste pour le voir.');
        }
        console.error('UPSERT ' + table + ' (' + r.status + '):', txt);
        throw new Error(table + ': ' + r.status + ' — ' + txt);
      }
      return r.json();
    });
  },
  async delete(table, filter) {
    return Verrou.requete('suppression ' + table, async function () {
      var r = await fetch(SUPABASE_URL + '/rest/v1/' + table + '?' + filter, {
        method: 'DELETE', headers: H()
      });
      if (!r.ok) throw new Error('DELETE ' + table + ': ' + r.status);
      return true;
    });
  },
  async deleteRow(table, id) {
    // Détecter si la clé primaire est 'ref' (stock) ou 'id'
    var pkField = (table === 'stock') ? 'ref' : 'id';
    return Verrou.requete('suppression ' + table, async function () {
      var r = await fetch(SUPABASE_URL + '/rest/v1/' + table + '?' + pkField + '=eq.' + encodeURIComponent(id), {
        method: 'DELETE', headers: H()
      });
      if (!r.ok) {
        var txt = await r.text();
        throw new Error('DELETE ' + table + ' (' + r.status + '): ' + txt);
      }
      return true;
    });
  }
};

// ============================================
// CHARGEMENT INITIAL
// ============================================
async function chargerDonnees() {
  showRealtimeIndicator(false); // indicateur discret de sync
  try {
    // `utilisateurs` n'est plus chargée : l'identité vit dans auth.users et le
    // rattachement dans `membres`, lus à la demande par renderGestionComptes().
    var res = await Promise.all([
      // Colonnes listées explicitement : `select=*` échouerait, la lecture de
      // `pin_hash` étant refusée même aux administrateurs. `a_un_pin` suffit
      // pour savoir si la cliente a accès au portail.
      _supa.select('clients', null, 'id,nom,tel,email,adresse,a_un_pin'),
      _supa.select('ventes',          'order=date.desc'),
      _supa.select('stock'),
      _supa.select('sorties',         'order=date.desc'),
      _supa.select('decaissements',   'order=date.desc'),
      _supa.select('comptes_clients'),
      _supa.select('mouvements_cc',   'order=id.asc'),
      _supa.select('reprises',        'order=date.desc'),
      _supa.select('bijoux_arrhes'),
      _supa.select('mouvements_arrhes'),
      _supa.select('connexions',      'order=id.desc&limit=100'),
      _supa.select('compteurs'),
      // La marchandise d'une facture, une ligne par article (migration 041).
      // En lecture seule : seule `enregistrer_vente()` y écrit.
      _supa.select('vente_lignes',    'order=vente_id.asc,ligne.asc')
    ]);

    var clients=res[0], ventes=res[1], stock=res[2],
        sorties=res[3], decaissements=res[4], comptes=res[5], mouvements=res[6],
        reprises=res[7], arrhes=res[8], mvtArrhes=res[9], connexions=res[10],
        compteurs=res[11], venteLignes=res[12];

    // Injecter mouvements dans comptes
    comptes.forEach(function(cc) {
      cc.mouvements = mouvements
        .filter(function(m){ return m.compte_id === cc.id; })
        .map(function(m){ return { date:m.date, type:m.type, montant:m.montant, note:m.note,
                                   creePar:m.created_by||null }; });
    });
    arrhes.forEach(function(a) {
      a.mouvements = mvtArrhes
        .filter(function(m){ return m.arrhes_id === a.id; })
        .map(function(m){ return { date:m.date, montant:m.montant, note:m.note }; });
    });

    // Compteurs
    var countersObj = {};
    compteurs.forEach(function(c){ countersObj[c.cle] = c.valeur; });

    // Mettre STATE à jour
    // Les lignes rejoignent leur vente, comme les mouvements rejoignent leur
    // compte juste au-dessus. Regroupées en une passe : une recherche par
    // vente ferait N parcours du tableau sur une liste qui grossit chaque jour.
    var lignesParVente = {};
    (venteLignes || []).forEach(function (l) {
      (lignesParVente[l.vente_id] = lignesParVente[l.vente_id] || []).push(mapVenteLigne(l));
    });

    STATE.clients        = clients;
    STATE.ventes         = ventes.map(mapVente);
    STATE.ventes.forEach(function (v) { v.lignes = lignesParVente[v.id] || []; });
    STATE.stock          = stock.map(mapStock);
    STATE.sorties        = sorties.map(mapSortie);
    STATE.decaissements  = decaissements.map(mapDecaiss);
    STATE.achatsClients  = reprises.map(mapReprise);
    STATE.comptesClients = comptes.map(mapCompte);
    STATE.bijouxArr      = arrhes;
    STATE.connexions     = connexions;
    if (Object.keys(countersObj).length) STATE.counters = countersObj;

    // Sync localStorage + rafraîchir l'affichage
    save();
    if(typeof renderDashboard==='function') renderDashboard();
    console.log('Supabase chargé — Ventes:', STATE.ventes.length, 'Stock:', STATE.stock.length);
  } catch(e) {
    console.error('Erreur chargement:', e);
    if(e.name !== 'AbortError') showToast('⚠ Sync Supabase échouée — données locales utilisées');
  } finally {
  }
}

// ============================================
// FONCTIONS D'ÉCRITURE (App → Supabase)
// ============================================
async function dbSaveVente(v) {
  var row = {
    id:v.id, date:v.date, client:v.client||null, client_id:v.clientId||v.client_id||null,
    description:v.description||null, type_bijou:v.typeBijou||null,
    carat:v.carat||null, poids:v.poids||0,
    local:v.local||0, importe:v.importe||0,
    paiement:v.paiement||null,
    montant:v.montant||0, acompte:v.acompte||0, restant:v.restant||0
  };
  if (v.numFacture)     row.num_facture      = v.numFacture;
  if (v.compteClientId) row.compte_client_id = v.compteClientId;
  if (v.noteComplement) row.note_complement  = v.noteComplement;
  row.paye_par_compte = v.payeParCompte || 0;
  row.annulee = v.annulee === true;
  if (v.annuleeLe)    row.annulee_le    = v.annuleeLe;
  if (v.annuleeMotif) row.annulee_motif = v.annuleeMotif;
  await _supa.upsert('ventes', row);
  await dbSaveCounters(['v','fac']);
}

async function dbDeleteVente(id) {
  await _supa.delete('ventes', 'id=eq.' + encodeURIComponent(id));
}

async function dbSaveStock(items) {
  if (!items || !items.length) return;
  await _supa.upsert('stock', (Array.isArray(items)?items:[items]).map(function(s){
    return { ref:s.ref, nom:s.nom, type_bijou:s.typeBijou||null,
      carat:s.carat||null, provenance:s.provenance||null, type:s.type||'autre',
      poids:s.poids||0, poids_total_g:s.poidsTotalG||0,
      qty:s.qty||0, prix:s.prix||0, seuil:s.seuil||50 };
  }));
  await dbSaveCounters(['stk']);
}

async function dbSaveClient(c) {
  await _supa.upsert('clients', {
    id:c.id, nom:c.nom, tel:c.tel||null, email:c.email||null, adresse:c.adresse||null
  });
  await dbSaveCounters(['cl']);
}

async function dbSaveCompteClient(cc) {
  await _supa.upsert('comptes_clients', {
    id:cc.id, client:cc.client, client_id:cc.clientId||cc.client_id||null,
    date_ouverture:cc.dateOuverture||null,
    solde:cc.solde||0, actif:cc.actif!==false
  });
  // Mouvements : on n'ajoute que ceux qui manquent.
  //
  // L'ancienne version supprimait tout l'historique du compte puis réinsérait
  // la liste présente en mémoire. Si celle-ci était incomplète — onglet ouvert
  // depuis longtemps, chargement partiel, deux appareils — les mouvements
  // absents disparaissaient définitivement, sans message. Sur un compte
  // d'épargne cliente, c'est une perte irrécupérable.
  if (cc.mouvements && cc.mouvements.length) {
    var existants = await _supa.select('mouvements_cc',
      'compte_id=eq.' + encodeURIComponent(cc.id));

    var cle = function(m){
      return [m.date, m.type, m.montant, (m.note || '')].join('|');
    };
    var dejaLa = {};
    existants.forEach(function(m){ dejaLa[cle(m)] = true; });

    var nouveaux = cc.mouvements
      .filter(function(m){ return !dejaLa[cle(m)]; })
      .map(function(m){
        return { compte_id:cc.id, date:m.date, type:m.type,
                 montant:m.montant, note:m.note||null };
      });

    if (nouveaux.length) await _supa.upsert('mouvements_cc', nouveaux);
  }
  await dbSaveCounters(['cc']);
}

async function dbSaveSortie(s) {
  await _supa.upsert('sorties', {
    id:s.id, date:s.date, type_bijou:s.typeBijou||null, carat:s.carat||null,
    poids:s.poids||0, nb_articles:s.nbArticles||0,
    motif:s.motif||null, commentaire:s.commentaire||null, valide_par:s.validePar||'admin'
  });
  await dbSaveCounters(['s']);
}

async function dbSaveDecaissement(d) {
  await _supa.upsert('decaissements', {
    id:d.id, date:d.date, categorie:d.categorie||null,
    description:d.description||null, montant:d.montant||0, saisi_par:d.saisiPar||null,
    origine_type:d.origineType||null, origine_id:d.origineId||null
  });
  await dbSaveCounters(['d']);
}

async function dbSaveReprise(r) {
  await _supa.upsert('reprises', {
    id:r.id, date:r.date, client:r.client||null, client_id:r.clientId||r.client_id||null,
    description:r.description||null, type_bijou:r.typeBijou||null,
    carat:r.carat||null, poids:r.poids||0,
    local:r.local||0, importe:r.importe||0,
    prix:r.prixPropose||0, note:r.note||null, photo:r.photo||null
  });
  await dbSaveCounters(['ac']);
}

async function dbSaveBijouArr(ba) {
  await _supa.upsert('bijoux_arrhes', {
    id:ba.id, date:ba.date, client:ba.client||null, client_id:ba.clientId||ba.client_id||null,
    article:ba.article||null, description:ba.description||null,
    prix_total:ba.prixTotal||0, arrhes_verse:ba.arrhesVerse||0,
    restant_du:ba.restantDu||0, date_echeance:ba.dateEcheance||null,
    statut:ba.statut||'en_cours'
  });
  if (ba.mouvements && ba.mouvements.length) {
    await _supa.delete('mouvements_arrhes', 'arrhes_id=eq.' + encodeURIComponent(ba.id));
    await _supa.upsert('mouvements_arrhes', ba.mouvements.map(function(m){
      return { arrhes_id:ba.id, date:m.date, montant:m.montant, note:m.note||null };
    }));
  }
  await dbSaveCounters(['ba']);
}

async function dbSaveConnexion(c) {
  await _supa.upsert('connexions', {
    id:c.id, user_id:c.userId||null, nom:c.nom,
    role:c.role, date:c.date, heure:c.heure, action:c.action
  });
  await dbSaveCounters(['cn']);
}

/**
 * Enregistre les compteurs de numérotation.
 *
 * `organisation_id` est indispensable : la clé primaire de `compteurs` est
 * devenue (organisation_id, cle) au passage multi-boutique. Sans lui,
 * PostgREST ne sait pas sur quoi fusionner et l'écriture échoue — le compteur
 * restait figé, le navigateur refabriquait des numéros déjà pris, et les
 * lignes existantes étaient écrasées.
 */
function _ligneCompteur(k) {
  var row = { cle:k, valeur:STATE.counters[k]||0 };
  if (typeof Auth !== 'undefined' && Auth.orgId()) row.organisation_id = Auth.orgId();
  return row;
}

async function dbSaveCounters(cles) {
  if (!cles || !cles.length) return;
  await _supa.upsert('compteurs', cles.map(_ligneCompteur));
}

// ============================================
// WRAPPER : écrire dans STATE + Supabase + toast erreur
// ============================================
async function db(label, fn) {
  try {
    await fn();
  } catch(e) {
    console.error('DB [' + label + ']:', e);
    showToast('Erreur: ' + e.message);
    throw e;
  }
}

// ============================================
// REALTIME — WebSocket Supabase
// ============================================
var _ws = null;
var _wsAlive = false;

// Jeton présenté au canal temps réel.
// Une fois RLS actif, Realtime n'envoie à chaque abonné que les lignes que ses
// policies autorisent — encore faut-il qu'il sache QUI écoute. Sans JWT, le
// canal est traité comme anonyme et ne diffuse plus rien.
function _wsToken() {
  if (typeof Auth !== 'undefined' && Auth.connecte()) {
    var h = Auth.enTetes();
    var bearer = h['Authorization'] || '';
    if (bearer.indexOf('Bearer ') === 0) return bearer.slice(7);
  }
  return SUPABASE_KEY;
}

function startRealtime() {
  if (_ws && _ws.readyState === WebSocket.OPEN) return;
  var url = SUPABASE_URL.replace('https://', 'wss://')
    + '/realtime/v1/websocket?apikey=' + SUPABASE_KEY + '&vsn=1.0.0';
  _ws = new WebSocket(url);

  _ws.onopen = function() {
    _wsAlive = true;
    showRealtimeIndicator(true);
    var token = _wsToken();
    // S'abonner à toutes les tables
    ['ventes','stock','clients','sorties','decaissements',
     'comptes_clients','mouvements_cc','reprises','bijoux_arrhes','compteurs']
    .forEach(function(t) {
      _ws.send(JSON.stringify({
        topic:   'realtime:public:' + t,
        event:   'phx_join',
        payload: { config: { broadcast:{self:false} }, access_token: token },
        ref:     t
      }));
    });
  };

  _ws.onmessage = function(e) {
    try {
      var msg = JSON.parse(e.data);
      // Heartbeat
      if (msg.event === 'heartbeat') {
        _ws.send(JSON.stringify({ topic:'phoenix', event:'heartbeat', payload:{}, ref:null }));
        return;
      }
      if (msg.event==='INSERT'||msg.event==='UPDATE'||msg.event==='DELETE') {
        var table = (msg.topic||'').replace('realtime:public:','');
        onRealtimeChange(msg.event, table, msg.payload&&msg.payload.record, msg.payload&&msg.payload.old_record);
      }
    } catch(_){}
  };

  _ws.onclose = function() {
    _wsAlive = false;
    _ws = null;
    showRealtimeIndicator(false);
    setTimeout(startRealtime, 3000); // reconnexion auto
  };

  _ws.onerror = function(e){ console.error('WS error:', e); };
}

function stopRealtime() {
  if (_ws) { _ws.onclose=null; _ws.close(); _ws=null; }
}

// Appelée après chaque renouvellement de JWT : un jeton expiré côté Realtime
// fait taire le canal sans erreur visible.
function refreshRealtimeToken() {
  if (!_ws || _ws.readyState !== WebSocket.OPEN) return;
  var token = _wsToken();
  ['ventes','stock','clients','sorties','decaissements',
   'comptes_clients','mouvements_cc','reprises','bijoux_arrhes','compteurs']
  .forEach(function(t) {
    _ws.send(JSON.stringify({
      topic:   'realtime:public:' + t,
      event:   'access_token',
      payload: { access_token: token },
      ref:     t + '_tok'
    }));
  });
}

function onRealtimeChange(event, table, record, old) {
  if (!record && event!=='DELETE') return;
  var id = record&&(record.id||record.ref||record.cle);

  switch(table) {
    case 'ventes':
      applyChange(STATE.ventes, event, mapVente(record||{}), old&&old.id, 'id');
      renderJournal(); renderDashboard(); break;

    case 'stock':
      applyChange(STATE.stock, event, mapStock(record||{}), old&&old.ref, 'ref');
      renderStocks(); renderDashboard(); break;

    case 'clients':
      applyChange(STATE.clients, event, record, old&&old.id, 'id');
      break;

    case 'sorties':
      applyChange(STATE.sorties, event, mapSortie(record||{}), old&&old.id, 'id');
      renderSorties(); break;

    case 'decaissements':
      applyChange(STATE.decaissements, event, mapDecaiss(record||{}), old&&old.id, 'id');
      renderDecaissements(); renderDashboard(); break;

    case 'comptes_clients':
      var cc = mapCompte(record||{});
      var idx = STATE.comptesClients.findIndex(function(x){return x.id===cc.id;});
      if (event==='DELETE') {
        STATE.comptesClients = STATE.comptesClients.filter(function(x){return x.id!==(old&&old.id);});
      } else if (idx>=0) {
        cc.mouvements = STATE.comptesClients[idx].mouvements||[];
        STATE.comptesClients[idx] = cc;
      } else {
        cc.mouvements = [];
        STATE.comptesClients.unshift(cc);
      }
      renderComptesClients(); break;

    case 'mouvements_cc':
      if (record&&record.compte_id) {
        _supa.select('mouvements_cc','compte_id=eq.'+encodeURIComponent(record.compte_id)+'&order=id.asc')
          .then(function(mvts){
            var ci=STATE.comptesClients.findIndex(function(x){return x.id===record.compte_id;});
            if(ci>=0){
              STATE.comptesClients[ci].mouvements=mvts.map(function(m){
                return{date:m.date,type:m.type,montant:m.montant,note:m.note};
              });
              renderComptesClients();
            }
          });
      }
      break;

    case 'reprises':
      applyChange(STATE.achatsClients, event, mapReprise(record||{}), old&&old.id, 'id');
      renderAchatsClients(); break;

    case 'bijoux_arrhes':
      var ba = record||{};
      var bai = STATE.bijouxArr.findIndex(function(x){return x.id===ba.id;});
      if (event==='DELETE') {
        STATE.bijouxArr=STATE.bijouxArr.filter(function(x){return x.id!==(old&&old.id);});
      } else if(bai>=0) {
        ba.mouvements=STATE.bijouxArr[bai].mouvements||[];
        STATE.bijouxArr[bai]=ba;
      } else {
        ba.mouvements=[];
        STATE.bijouxArr.unshift(ba);
      }
      renderBijouxArr(); renderDashboard(); break;

    case 'compteurs':
      if(record) STATE.counters[record.cle]=record.valeur; break;
  }
  save(); // sync localStorage
}

function applyChange(arr, event, item, oldId, key) {
  if (event==='DELETE') {
    var i=arr.findIndex(function(x){return x[key]===oldId;});
    if(i>=0) arr.splice(i,1);
  } else {
    var j=arr.findIndex(function(x){return x[key]===item[key];});
    if(j>=0) {
      // Les lignes d'une facture n'arrivent pas par ce canal : `vente_lignes`
      // n'est pas écoutée, et `mapVente()` ne les porte pas. Les laisser
      // tomber ferait réimprimer la facture d'une vente à trois articles sur
      // une seule ligne — la ligne du résumé. On les reprend donc de l'objet
      // qu'on remplace, et `chargerDonnees()` les rafraîchira pour de bon.
      if (arr[j].lignes && !item.lignes) item.lignes = arr[j].lignes;
      arr[j]=item;
    } else arr.unshift(item);
  }
}

// ============================================
// FONCTIONS DE MAPPING snake_case → camelCase
// ============================================
function mapVente(v) {
  return { id:v.id, date:v.date, client:v.client, description:v.description, clientId:v.client_id||null,
    typeBijou:v.type_bijou, carat:v.carat, poids:v.poids||0,
    local:v.local||0, importe:v.importe||0, paiement:v.paiement,
    montant:v.montant||0, acompte:v.acompte||0, restant:v.restant||0,
    numFacture:v.num_facture, compteClientId:v.compte_client_id,
    noteComplement:v.note_complement,
    annulee:v.annulee===true, annuleeLe:v.annulee_le, annuleeMotif:v.annulee_motif,
    payeParCompte:v.paye_par_compte||0, creePar:v.created_by||null };
}
function mapVenteLigne(l) {
  return { ligne:l.ligne, stockRef:l.stock_ref||null, description:l.description||'',
    typeBijou:l.type_bijou||null, carat:l.carat||null,
    poids:l.poids||0, local:l.local||0, importe:l.importe||0,
    nbArticles:l.nb_articles||0, montant:l.montant||0 };
}
function mapStock(s) {
  return { ref:s.ref, nom:s.nom, typeBijou:s.type_bijou, carat:s.carat,
    provenance:s.provenance, type:s.type, poids:s.poids||0,
    poidsTotalG:s.poids_total_g||0, qty:s.qty||0, prix:s.prix||0, seuil:s.seuil||50 };
}
function mapSortie(s) {
  return { id:s.id, date:s.date, typeBijou:s.type_bijou||s.typeBijou,
    carat:s.carat, poids:s.poids||0, nbArticles:s.nb_articles||s.nbArticles||0,
    motif:s.motif, commentaire:s.commentaire, validePar:s.valide_par||s.validePar };
}
function mapDecaiss(d) {
  return { id:d.id, date:d.date, categorie:d.categorie,
    description:d.description, montant:d.montant||0, saisiPar:d.saisi_par||d.saisiPar,
    origineType:d.origine_type||null, origineId:d.origine_id||null };
}
function mapCompte(cc) {
  return { id:cc.id, client:cc.client, clientId:cc.client_id||null,
    dateOuverture:cc.date_ouverture||cc.dateOuverture||null,
    solde:cc.solde||0, actif:cc.actif!==false, mouvements:cc.mouvements||[] };
}
function mapReprise(r) {
  // `provenance` et `created_at` étaient lus de la base et jetés ici : la
  // fiche de détail ne pouvait donc pas les montrer, alors qu'ils sont
  // enregistrés. Une colonne qu'on ne mappe pas est une colonne qui n'existe
  // pas pour l'écran.
  return { id:r.id, date:r.date, client:r.client, description:r.description, clientId:r.client_id||null,
    typeBijou:r.type_bijou||r.typeBijou, carat:r.carat, poids:r.poids||0,
    local:r.local||0, importe:r.importe||0, prixPropose:r.prix||r.prixPropose||0,
    provenance:r.provenance||null, creeLe:r.created_at||null,
    note:r.note, photo:r.photo, creePar:r.created_by||null };
}

// ============================================
// INDICATEUR TEMPS RÉEL
// ============================================
function showRealtimeIndicator(on) {
  var el = document.getElementById('rt-indicator');
  if (!el) {
    el = document.createElement('div');
    el.id = 'rt-indicator';
    el.style.cssText = 'position:fixed;bottom:14px;right:14px;padding:5px 11px;' +
      'border-radius:20px;font-size:11px;font-weight:600;z-index:9998;' +
      'display:flex;align-items:center;gap:5px;transition:opacity 0.5s;';
    document.body.appendChild(el);
  }
  var dot = '<span style="width:7px;height:7px;border-radius:50%;display:inline-block;background:';
  if (on) {
    el.style.cssText += 'background:rgba(76,175,80,0.12);color:#4caf50;border:1px solid rgba(76,175,80,0.3);';
    el.innerHTML = dot + '#4caf50"></span> Temps réel';
    setTimeout(function(){ el.style.opacity='0.5'; }, 3000);
  } else {
    el.style.opacity='1';
    el.style.cssText += 'background:rgba(244,67,54,0.12);color:#f44336;border:1px solid rgba(244,67,54,0.3);';
    el.innerHTML = dot + '#f44336"></span> Reconnexion...';
  }
}

// ============================================
// OVERLAY CHARGEMENT
// ============================================
function showLoadingOverlay(show) {
  var el = document.getElementById('supa-loading');
  if (!el) {
    el = document.createElement('div');
    el.id = 'supa-loading';
    el.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;' +
      'background:rgba(26,25,22,0.9);z-index:9999;' +
      'display:flex;align-items:center;justify-content:center;flex-direction:column;gap:14px';
    el.innerHTML = '<div style="width:44px;height:44px;border:3px solid rgba(201,168,76,0.3);' +
      'border-top-color:#C9A84C;border-radius:50%;animation:ks 0.8s linear infinite"></div>' +
      '<div style="color:#C9A84C;font-size:13px;letter-spacing:2px">Chargement KAYOR</div>' +
      '<style>@keyframes ks{to{transform:rotate(360deg)}}</style>';
    document.body.appendChild(el);
  }
  el.style.display = show ? 'flex' : 'none';
}

// ============================================
// CYCLE COMPLET : ÉCRITURE → LECTURE → AFFICHAGE
// ============================================

// Fonction centrale : écrit dans Supabase, relit, met à jour STATE, render
async function supaWriteReadRender(table, data, mapFn, stateKey, renderFn, idField) {
  idField = idField || 'id';
  try {
    // 1. ÉCRITURE
    await _supa.upsert(table, Array.isArray(data) ? data : [data]);

    // 2. LECTURE (relire depuis Supabase)
    var filter = Array.isArray(data)
      ? idField + '=in.(' + data.map(function(d){ return d[idField]; }).join(',') + ')'
      : idField + '=eq.' + encodeURIComponent(data[idField]);
    var rows = await _supa.select(table, filter);

    // 3. MISE À JOUR STATE
    rows.forEach(function(row) {
      var mapped = mapFn ? mapFn(row) : row;
      var arr = STATE[stateKey];
      var idx = arr.findIndex(function(x){ return x[idField] === mapped[idField]; });
      if (idx >= 0) {
        arr[idx] = mapped;
      } else {
        arr.unshift(mapped);
      }
    });

    // 4. AFFICHAGE
    if (renderFn) renderFn();

    return rows;
  } catch(err) {
    console.error('supaWriteReadRender erreur [' + table + ']:', err);
    showToast('Erreur: ' + err.message);
    throw err;
  }
}

// Variante DELETE : supprime, relit la liste, met à jour STATE, render
async function supaDeleteReadRender(table, id, stateKey, renderFn, idField) {
  idField = idField || 'id';
  try {
    await _supa.deleteRow(table, id);
    STATE[stateKey] = STATE[stateKey].filter(function(x){ return x[idField] !== id; });
    if (renderFn) renderFn();
  } catch(err) {
    console.error('supaDeleteReadRender erreur [' + table + ']:', err);
    showToast('Erreur suppression: ' + err.message);
    throw err;
  }
}

// ── Fonctions spécialisées par entité ─────────────────────────────────────

async function syncVente(v) {
  var row = {
    id:v.id, date:v.date, client:v.client||null, description:v.description||null, client_id:v.clientId||v.client_id||null,
    type_bijou:v.typeBijou||null, carat:v.carat||null, poids:v.poids||0,
    local:v.local||0, importe:v.importe||0, paiement:v.paiement||null,
    montant:v.montant||0, acompte:v.acompte||0, restant:v.restant||0
  };
  if (v.numFacture)     row.num_facture      = v.numFacture;
  if (v.compteClientId) row.compte_client_id = v.compteClientId;
  if (v.noteComplement) row.note_complement  = v.noteComplement;
  row.paye_par_compte = v.payeParCompte || 0;
  row.annulee = v.annulee === true;
  if (v.annuleeLe)    row.annulee_le    = v.annuleeLe;
  if (v.annuleeMotif) row.annulee_motif = v.annuleeMotif;
  return supaWriteReadRender('ventes', row, mapVente, 'ventes',
    function(){ renderJournal(); renderDashboard(); });
}

async function syncStock(items) {
  if (!items || !items.length) return;
  var rows = items.map(function(s) {
    return { ref:s.ref, nom:s.nom, type_bijou:s.typeBijou||null, carat:s.carat||null,
      provenance:s.provenance||null, type:s.type||'autre',
      poids:s.poids||0, poids_total_g:s.poidsTotalG||0,
      qty:s.qty||0, prix:s.prix||0, seuil:s.seuil||50 };
  });
  // Upsert batch
  await _db('syncStock', async function() {
    await _supa.upsert('stock', rows);
    // Relire depuis Supabase
    var refs = items.map(function(s){ return s.ref; });
    var fresh = await _supa.select('stock', 'ref=in.(' + refs.join(',') + ')');
    fresh.forEach(function(row) {
      var mapped = mapStock(row);
      var idx = STATE.stock.findIndex(function(x){ return x.ref === mapped.ref; });
      if (idx >= 0) STATE.stock[idx] = mapped;
      else STATE.stock.unshift(mapped);
    });
    renderStocks(); renderDashboard();
    await saveCompteurs(['stk']);
  });
}

async function syncSortie(s) {
  var row = { id:s.id, date:s.date, type_bijou:s.typeBijou||null, carat:s.carat||null,
    poids:s.poids||0, nb_articles:s.nbArticles||0,
    motif:s.motif||null, commentaire:s.commentaire||null, valide_par:s.validePar||'admin' };
  return supaWriteReadRender('sorties', row, mapSortie, 'sorties',
    function(){ renderSorties(); });
}

async function syncClient(c) {
  return supaWriteReadRender('clients',
    { id:c.id, nom:c.nom, tel:c.tel||null, email:c.email||null, adresse:c.adresse||null },
    function(row){ return row; }, 'clients',
    function(){ renderClients(); });
}

async function syncCompteClient(cc) {
  await _db('syncCompteClient', async function() {
    // Écrire le compte
    await _supa.upsert('comptes_clients', {
      id:cc.id, client:cc.client, date_ouverture:cc.dateOuverture||null, client_id:cc.clientId||cc.client_id||null,
      solde:cc.solde||0, actif:cc.actif!==false
    });
    // Écrire les mouvements (delete + insert)
    if (cc.mouvements && cc.mouvements.length) {
      await fetch(SUPABASE_URL+'/rest/v1/mouvements_cc?compte_id=eq.'+encodeURIComponent(cc.id), {
        method:'DELETE', headers:H
      });
      await _supa.upsert('mouvements_cc', cc.mouvements.map(function(m) {
        return { compte_id:cc.id, date:m.date, type:m.type, montant:m.montant, note:m.note||null };
      }));
    }
    // Relire depuis Supabase
    var freshCC = await _supa.select('comptes_clients', 'id=eq.'+encodeURIComponent(cc.id));
    var freshMVT = await _supa.select('mouvements_cc', 'compte_id=eq.'+encodeURIComponent(cc.id)+'&order=id.asc');
    if (freshCC.length) {
      var mapped = mapCompte(freshCC[0]);
      mapped.mouvements = freshMVT.map(function(m){
        return { date:m.date, type:m.type, montant:m.montant, note:m.note };
      });
      var idx = STATE.comptesClients.findIndex(function(x){ return x.id === cc.id; });
      if (idx >= 0) STATE.comptesClients[idx] = mapped;
      else STATE.comptesClients.unshift(mapped);
    }
    renderComptesClients();
    await saveCompteurs(['cc']);
  });
}

async function syncDecaissement(d) {
  var row = { id:d.id, date:d.date, categorie:d.categorie||null,
    description:d.description||null, montant:d.montant||0, saisi_par:d.saisiPar||null,
    origine_type:d.origineType||null, origine_id:d.origineId||null };
  return supaWriteReadRender('decaissements', row, mapDecaissement, 'decaissements',
    function(){ renderDecaissements(); renderDashboard(); });
}

async function syncReprise(r) {
  var row = { id:r.id, date:r.date, client:r.client||null, description:r.description||null, client_id:r.clientId||r.client_id||null,
    type_bijou:r.typeBijou||null, carat:r.carat||null, poids:r.poids||0,
    local:r.local||0, importe:r.importe||0, prix:r.prixPropose||0,
    note:r.note||null, photo:r.photo||null };
  return supaWriteReadRender('reprises', row, mapReprise, 'achatsClients',
    function(){ renderAchatsClients(); renderDashboard(); });
}

async function syncBijouArr(ba) {
  await _db('syncBijouArr', async function() {
    await _supa.upsert('bijoux_arrhes', {
      id:ba.id, date:ba.date, client:ba.client||null, client_id:ba.clientId||ba.client_id||null,
      article:ba.article||null, description:ba.description||null,
      prix_total:ba.prixTotal||0, arrhes_verse:ba.arrhesVerse||0,
      restant_du:ba.restantDu||0, date_echeance:ba.dateEcheance||null,
      statut:ba.statut||'en_cours'
    });
    if (ba.mouvements && ba.mouvements.length) {
      await _supa.upsert('mouvements_arrhes', ba.mouvements.map(function(m){
        return { arrhes_id:ba.id, date:m.date, montant:m.montant, note:m.note||null };
      }));
    }
    // Relire
    var fresh = await _supa.select('bijoux_arrhes', 'id=eq.'+encodeURIComponent(ba.id));
    if (fresh.length) {
      var mapped = fresh[0];
      mapped.mouvements = ba.mouvements || [];
      var idx = STATE.bijouxArr.findIndex(function(x){ return x.id === ba.id; });
      if (idx >= 0) STATE.bijouxArr[idx] = mapped;
      else STATE.bijouxArr.unshift(mapped);
    }
    renderBijouxArr(); renderDashboard();
    await saveCompteurs(['ba']);
  });
}

// ============================================
// ÉCRITURE + RELECTURE DEPUIS SUPABASE
// Pattern : App → Supabase → App
// ============================================

async function _writeAndRefresh(table, data, refreshFn) {
  try {
    await _supa.upsert(table, Array.isArray(data) ? data : [data]);
    // Relire depuis Supabase pour avoir les données à jour
    if (refreshFn) await refreshFn();
  } catch(err) {
    console.error('Erreur write+refresh ['+table+']:', err);
    showToast('Erreur: ' + err.message);
  }
}

// Relire et mettre à jour STATE pour chaque entité
async function reloadVentes() {
  var rows = await _supa.select('ventes', 'order=date.desc');
  STATE.ventes = rows.map(mapVente);
  renderJournal(); renderDashboard();
}
async function reloadStock() {
  var rows = await _supa.select('stock');
  STATE.stock = rows.map(mapStock);
  renderStocks(); renderDashboard();
}
async function reloadClients() {
  var rows = await _supa.select('clients');
  STATE.clients = rows;
  if(typeof renderClients==='function') renderClients();
}
async function reloadSorties() {
  var rows = await _supa.select('sorties', 'order=date.desc');
  STATE.sorties = rows.map(mapSortie);
  renderSorties();
}
async function reloadDecaissements() {
  var rows = await _supa.select('decaissements', 'order=date.desc');
  STATE.decaissements = rows.map(mapDecaissement);
  renderDecaissements(); renderDashboard();
}
async function reloadComptes() {
  var ccs = await _supa.select('comptes_clients');
  var mvts = await _supa.select('mouvements_cc', 'order=id.asc');
  STATE.comptesClients = ccs.map(function(cc) {
    return Object.assign(mapCompte(cc), {
      mouvements: mvts.filter(function(m){return m.compte_id===cc.id;})
        .map(function(m){return {date:m.date,type:m.type,montant:m.montant,note:m.note};})
    });
  });
  renderComptesClients();
}
async function reloadReprises() {
  var rows = await _supa.select('reprises', 'order=date.desc');
  STATE.achatsClients = rows.map(mapReprise);
  renderAchatsClients();
}
async function reloadArrhes() {
  var rows = await _supa.select('bijoux_arrhes');
  var mvts = await _supa.select('mouvements_arrhes');
  STATE.bijouxArr = rows.map(function(ba) {
    return Object.assign({}, ba, {
      mouvements: mvts.filter(function(m){return m.arrhes_id===ba.id;})
        .map(function(m){return {date:m.date,montant:m.montant,note:m.note};})
    });
  });
  renderBijouxArr(); renderDashboard();
}
async function reloadCompteurs() {
  var rows = await _supa.select('compteurs');
  rows.forEach(function(r){ STATE.counters[r.cle]=r.valeur; });
}

// ── Fonctions de sauvegarde avec rechargement ──────────────────────────────
async function saveVente(v) {
  // Attention : trois fonctions écrivent dans `ventes` (dbSaveVente, syncVente,
  // saveVente). Toute nouvelle colonne doit être ajoutée aux trois — l'oubli
  // ici a fait que `annulee` ne partait jamais en base : un remboursement
  // créait bien le décaissement, mais la vente restait comptée au chiffre
  // d'affaires.
  await _writeAndRefresh('ventes', {
    id:v.id, date:v.date, client:v.client||null, client_id:v.clientId||v.client_id||null,
    description:v.description||null, type_bijou:v.typeBijou||null,
    carat:v.carat||null, poids:v.poids||0,
    local:v.local||0, importe:v.importe||0, paiement:v.paiement||null,
    montant:v.montant||0, acompte:v.acompte||0, restant:v.restant||0,
    paye_par_compte: v.payeParCompte||0,
    annulee: v.annulee === true,
    ...(v.annuleeLe       && {annulee_le:       v.annuleeLe}),
    ...(v.annuleeMotif    && {annulee_motif:    v.annuleeMotif}),
    ...(v.numFacture      && {num_facture:      v.numFacture}),
    ...(v.compteClientId  && {compte_client_id: v.compteClientId}),
    ...(v.noteComplement  && {note_complement:  v.noteComplement})
  }, async function() {
    await reloadVentes();
    await saveCompteurs(['v','fac']);
  });
}

async function saveStock(s) {
  await _writeAndRefresh('stock', {
    ref:s.ref, nom:s.nom, type_bijou:s.typeBijou||null,
    carat:s.carat||null, provenance:s.provenance||null,
    type:s.type||'autre', poids:s.poids||0,
    poids_total_g:s.poidsTotalG||0, qty:s.qty||0,
    prix:s.prix||0, seuil:s.seuil||50
  }, async function() {
    await reloadStock();
    await saveCompteurs(['stk']);
  });
}

async function saveStockBatch(items) {
  if (!items || !items.length) return;
  await _writeAndRefresh('stock', items.map(function(s) {
    return {
      ref:s.ref, nom:s.nom, type_bijou:s.typeBijou||null,
      carat:s.carat||null, provenance:s.provenance||null,
      type:s.type||'autre', poids:s.poids||0,
      poids_total_g:s.poidsTotalG||0, qty:s.qty||0,
      prix:s.prix||0, seuil:s.seuil||50
    };
  }), reloadStock);
}

/**
 * Demande au serveur le prochain identifiant d'une série (D-0002, V-0006…).
 *
 * Le calculer dans le navigateur à partir du compteur en cache refabriquait
 * un numéro déjà pris dès que ce cache était en retard — et l'écriture en
 * upsert écrasait alors la ligne existante au lieu d'en créer une.
 */
/*
 * DELIBEREMENT HORS DU VERROU D'ECRITURE.
 *
 * `prochainsIdsVente()` demande les deux numéros EN PARALLELE. Les passer par
 * `Verrou.requete()` ferait refuser le second dès que l'appel a lieu hors
 * geste — la vente tomberait sur « une opération est déjà en cours ».
 *
 * Et le risque couvert serait nul : un clic refait consomme un numéro de plus,
 * donc un trou dans la numérotation, jamais une double écriture. C'est
 * l'entorse assumée de la migration 032.
 */
async function prochainId(cle, prefixe, largeur) {
  var r = await fetch(SUPABASE_URL + '/rest/v1/rpc/prochain_id', {
    method: 'POST', headers: H(),
    body: JSON.stringify({ p_cle: cle, p_prefixe: prefixe, p_largeur: largeur || 4 })
  });
  if (!r.ok) throw await _erreurRpc(r, 'Numérotation indisponible');
  return r.json();   // PostgREST renvoie la chaîne directement
}

/** Identifiant de vente + numéro de facture, attribués par le serveur. */
async function prochainsIdsVente() {
  var r = await Promise.all([prochainId('v','V',4), prochainId('fac','FAC',4)]);
  return { id: r[0], numFacture: r[1] };
}

/** Ouvre un compte épargne avec son dépôt initial — une seule transaction. */
async function ouvrirCompteEpargne(compteId, client, date, depotInitial, clientId) {
  return Verrou.requete('ouverture de compte', async function () {
    var r = await fetch(SUPABASE_URL + '/rest/v1/rpc/ouvrir_compte_epargne', {
      method: 'POST', headers: H(),
      // `p_client` reste le nom affiche ; `p_client_id` est ce qui designe la
      // cliente depuis la migration 025. Le serveur verifie que l'identifiant
      // appartient bien a la boutique.
      body: JSON.stringify({ p_compte_id: compteId, p_client: client,
                             p_date: date, p_depot_initial: depotInitial,
                             p_client_id: clientId || null,
                             p_cle: Verrou.cleCourante() })
    });
    if (!r.ok) throw await _erreurRpc(r, 'Création refusée');
    return r.json();
  });
}

/**
 * Enregistre un dépôt sur un compte épargne.
 * Ouvert à toute l'équipe : c'est une saisie de comptoir. Le serveur écrit le
 * mouvement puis recale le solde sur l'historique, donc les deux ne peuvent
 * plus diverger.
 */
async function depotCompteEpargne(compteId, montant, date, note) {
  return Verrou.requete('dépôt', async function () {
    var r = await fetch(SUPABASE_URL + '/rest/v1/rpc/depot_compte_epargne', {
      method: 'POST', headers: H(),
      body: JSON.stringify({ p_compte_id: compteId, p_montant: montant,
                             p_date: date || null, p_note: note || null,
                             p_cle: Verrou.cleCourante() })
    });
    if (!r.ok) throw await _erreurRpc(r, 'Dépôt refusé');
    return r.json();
  });
}

/**
 * Transforme une réponse d'erreur PostgREST en message lisible.
 *
 * Sept appels se contentaient du code HTTP : « Vente refusée (500) » ne dit
 * ni quelle contrainte a sauté, ni sur quelle colonne, ni pourquoi. Or
 * PostgreSQL l'avait écrit dans le corps de la réponse — et on le jetait.
 * Une panne devenait indiagnosticable sans accès à la base.
 *
 * `message` porte l'exception volontaire de nos fonctions (« Solde
 * insuffisant »), donc il passe en tête. `details` et `hint` viennent du
 * moteur : utiles au dépannage, mais derrière.
 */
async function _erreurRpc(r, prefixe) {
  var d = {};
  try { d = await r.json(); } catch (e) { /* corps vide ou illisible */ }
  var msg    = d.message || d.erreur || d.msg || '';
  var detail = [d.details, d.hint].filter(Boolean).join(' · ');
  if (!msg) return new Error(prefixe + ' (' + r.status + ').');
  return new Error(prefixe + ' : ' + msg + (detail ? ' — ' + detail : ''));
}

/**
 * Vente réglée en tout ou partie sur l'épargne d'une cliente.
 *
 * La vente et le retrait sur le compte sont écrits dans une seule transaction
 * serveur. Les enchaîner depuis le navigateur laissait passer le retrait
 * quand la vente échouait — une cliente y a perdu 40 000 F d'épargne.
 */
/**
 * Enregistrer une vente — la vente, ses lignes et la déduction du stock en
 * UNE transaction (migration 041).
 *
 * Avant, le navigateur enchaînait `prochainsIdsVente()`, puis une déduction
 * de stock par article, puis l'upsert de la vente : trois allers-retours que
 * rien ne liait. Une panne au milieu laissait du stock déduit sans vente.
 * Avec plusieurs articles, ce serait une vente à deux lignes sur trois.
 *
 * Les numéros ne sont plus demandés ici : le serveur les réserve DANS la
 * transaction, donc un échec ne consomme plus de numéro.
 */
async function enregistrerVenteServeur(vente, lignes) {
  return Verrou.requete('enregistrement de la vente', async function () {
    var r = await fetch(SUPABASE_URL + '/rest/v1/rpc/enregistrer_vente', {
      method: 'POST', headers: H(),
      body: JSON.stringify({
        p_cle:    Verrou.cleCourante(),
        p_vente:  vente,
        p_lignes: lignes
      })
    });
    if (!r.ok) throw await _erreurRpc(r, 'Vente refusée');
    var d = await r.json();
    if (d && d.ok === false) throw new Error(d.erreur || 'Vente refusée.');
    return d;
  });
}

async function venteSurCompteEpargne(p) {
 return Verrou.requete('vente sur épargne', async function () {
  var r = await fetch(SUPABASE_URL + '/rest/v1/rpc/vente_sur_compte_epargne', {
    method: 'POST', headers: H(),
    body: JSON.stringify({
      p_cle:             Verrou.cleCourante(),
      p_vente_id:        p.id,
      p_compte_id:       p.compteId,
      p_date:            p.date,
      p_description:     p.description || null,
      p_montant:         p.montant || 0,
      p_montant_compte:  p.montantCompte || 0,
      p_paiement:        p.paiement || 'compte',
      p_carat:           p.carat || null,
      p_type_bijou:      p.typeBijou || null,
      p_num_facture:     p.numFacture || null,
      p_note_complement: p.noteComplement || null,
      // Ce que la cliente verse aujourd'hui EN PLUS du compte. Le serveur en
      // déduit l'acompte et le restant dû : une vente sur épargne peut donc
      // rester partiellement due (migration 014).
      p_espece:          p.espece || 0,
      // Le poids n'était pas transmis : le stock baissait, la vente n'en
      // gardait aucune trace (migration 022).
      p_poids:           p.poids   || 0,
      p_local:           p.local   || 0,
      p_importe:         p.importe || 0
    })
  });
  if (!r.ok) throw await _erreurRpc(r, 'Vente refusée');
  return r.json();
 });
}

/**
 * Encaisse un versement sur une commande en arrhes.
 *
 * Ouvert à toute l'équipe, contrairement à la modification d'une vente.
 * Le serveur ne laisse toucher que l'acompte et le restant, et refuse un
 * montant supérieur au reste dû ou une vente annulée.
 */
async function enregistrerPaiementVente(venteId, montant, date, paiement) {
  return Verrou.requete('encaissement', async function () {
    var r = await fetch(SUPABASE_URL + '/rest/v1/rpc/enregistrer_paiement_vente', {
      method: 'POST', headers: H(),
      body: JSON.stringify({
        p_vente_id: venteId, p_montant: montant,
        p_date: date || null, p_paiement: paiement || null,
        // Ce geste n'insère aucune ligne : il incrémente `acompte`. Aucune
        // contrainte d'unicité ne pouvait donc l'attraper — d'où la table
        // `gestes` plutôt qu'une colonne (migration 033, § 2).
        p_cle: Verrou.cleCourante()
      })
    });
    if (!r.ok) throw await _erreurRpc(r, 'Paiement refusé');
    return r.json();
  });
}

/**
 * Annule une commande sur laquelle RIEN n'a été encaissé.
 *
 * Ouvert à toute l'équipe, et c'est le point : une commande « à la
 * livraison » qui ne se fera pas n'a pas bougé la caisse d'un franc, donc la
 * défaire est un geste de comptoir. Dès qu'un acompte existe, le serveur
 * refuse : l'annulation passe alors par le remboursement, qui fait sortir de
 * l'argent et reste réservé à l'administratrice.
 *
 * `ventes_upd` n'a PAS été élargie pour cela : ouvrir l'UPDATE aurait aussi
 * ouvert la modification du montant et de la cliente — c'est la même ligne
 * en base. Une fonction, pas une permission (migration 046).
 */
async function annulerCommandeNonEncaissee(venteId, motif) {
  return Verrou.requete('annulation', async function () {
    var r = await fetch(SUPABASE_URL + '/rest/v1/rpc/annuler_commande_non_encaissee', {
      method: 'POST', headers: H(),
      body: JSON.stringify({
        p_vente_id: venteId, p_motif: motif || null,
        // Deux clics simultanés verraient tous deux `annulee = false` avant
        // que le premier ne valide : le contrôle d'état ne rattrape que le
        // rejeu séquentiel, la clé rattrape le reste.
        p_cle: Verrou.cleCourante()
      })
    });
    if (!r.ok) throw await _erreurRpc(r, 'Annulation refusée');
    return r.json();
  });
}

/**
 * Pose ou retire le code PIN d'accès au portail.
 * Le code est haché par PostgreSQL ; il n'est jamais stocké en clair, ni
 * renvoyé. Passer une chaîne vide retire l'accès au portail.
 */
// Pas de clé de geste : poser un code revient à écrire une valeur, pas à
// ajouter une ligne. Le refaire deux fois laisse le même état. Ce geste est
// donc déjà idempotent, et lui ajouter un registre n'apporterait rien.
async function definirPinClient(clientId, pin) {
  return Verrou.requete('code PIN', async function () {
    var r = await fetch(SUPABASE_URL + '/rest/v1/rpc/definir_pin_client', {
      method: 'POST', headers: H(),
      body: JSON.stringify({ p_client_id: clientId, p_pin: pin || '' })
    });
    if (!r.ok) throw await _erreurRpc(r, 'Enregistrement du code refusé');
    return r.json();
  });
}

/**
 * Solde un compte épargne : mouvement, solde recalé et, si l'argent est rendu
 * en espèces, le décaissement qui le fait sortir de la caisse — le tout en une
 * transaction côté serveur. Voir migration 013.
 */
/*
 * SANS CLE DE GESTE, ET C'EST UN CHOIX.
 *
 * Elle écrit pourtant deux lignes — un mouvement et un décaissement. Mais
 * elle recalcule le solde depuis l'historique avant d'agir, et refuse un
 * compte déjà à zéro. Un rejeu tombe donc sur « Ce compte est déjà à zéro »
 * : il n'écrit rien. Le geste est protégé par sa propre logique.
 *
 * CLAUDE.md la liste parmi les fonctions vérifiées correctes « à ne pas
 * rouvrir par symétrie ». La seule chose qu'une clé améliorerait est le
 * message après un abandon réseau — pas la sûreté. Insuffisant pour
 * réécrire une fonction qui touche à de l'argent rendu à une cliente.
 */
async function viderCompteEpargne(compteId, motif, date, note) {
  return Verrou.requete('solde de compte', async function () {
    var r = await fetch(SUPABASE_URL + '/rest/v1/rpc/vider_compte_epargne', {
      method: 'POST', headers: H(),
      body: JSON.stringify({ p_compte_id: compteId, p_motif: motif,
                             p_date: date || null, p_note: note || null })
    });
    if (!r.ok) throw await _erreurRpc(r, 'Opération refusée');
    var d = await r.json();
    if (d && d.ok === false) throw new Error(d.erreur || 'Opération refusée.');
    return d;
  });
}

/**
 * Comptes de l'équipe, créés et repris en main par la propriétaire.
 *
 * Passe par la fonction serveur `membres-admin`, seul endroit du projet qui
 * détient la clé de service. Elle revérifie que l'appelante est bien
 * propriétaire de SA boutique avant d'agir — le navigateur ne décide rien.
 */
/*
 * Verrouillée elle aussi — sans clé de geste, qui n'aurait pas de sens ici :
 * créer un compte deux fois échoue sur l'adresse déjà prise, et remplacer un
 * mot de passe deux fois par la même valeur laisse le même état. Le verrou
 * sert donc surtout à empêcher deux créations de boutique concurrentes, dont
 * la seconde laisserait une boutique sans propriétaire.
 */
async function appelMembresAdmin(corps) {
 return Verrou.requete('compte / boutique', async function () {
  // En-têtes construits à la main, SANS le `Prefer` que H() ajoute pour
  // PostgREST : il ne veut rien dire pour une Edge Function, et le navigateur
  // refusait tout l'appel parce que la préflight ne l'autorisait pas —
  // « Failed to fetch », sans autre explication.
  var h = (typeof Auth !== 'undefined' && Auth.connecte())
    ? Auth.enTetes()
    : { 'Content-Type': 'application/json', 'apikey': SUPABASE_KEY,
        'Authorization': 'Bearer ' + SUPABASE_KEY };

  var r;
  try {
    r = await fetch(SUPABASE_URL + '/functions/v1/membres-admin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json',
                 'apikey': h['apikey'], 'Authorization': h['Authorization'] },
      body: JSON.stringify(corps)
    });
  } catch (e) {
    // fetch ne lève que sur un échec réseau. « Failed to fetch » tout nu
    // n'apprend rien à la personne devant l'écran.
    throw new Error('Serveur injoignable. Vérifiez votre connexion, puis réessayez.');
  }
  var d = await r.json().catch(function () { return {}; });
  if (!r.ok || d.ok === false) {
    throw new Error(d.erreur || 'Opération refusée (' + r.status + ').');
  }
  return d;
 });
}

function creerCompteMembre(p) {
  return appelMembresAdmin({
    action: 'creer', identifiant: p.identifiant, nom: p.nom,
    role: p.role, motdepasse: p.motdepasse, telephone: p.telephone || ''
  });
}

function changerMotDePasseMembre(userId, motdepasse) {
  return appelMembresAdmin({ action: 'motdepasse', user_id: userId, motdepasse: motdepasse });
}

async function saveClient(c) {
  // Le code PIN ne passe plus par ici : la colonne `clients.pin` a disparu au
  // profit d'une empreinte bcrypt, posée par la fonction serveur
  // definir_pin_client(). Continuer à l'envoyer ferait échouer l'écriture.
  var row = { id:c.id, nom:c.nom, tel:c.tel||null, email:c.email||null, adresse:c.adresse||null };
  await _writeAndRefresh('clients', row, async function() {
    await reloadClients();
    await saveCompteurs(['cl']);
  });
}

async function saveCompteClient(cc) {
  await _writeAndRefresh('comptes_clients', {
    id:cc.id, client:cc.client, client_id:cc.clientId||cc.client_id||null,
    date_ouverture:cc.dateOuverture||null,
    solde:cc.solde||0, actif:cc.actif!==false
  }, null);
  // Mouvements : supprimer et réinsérer
  if (cc.mouvements && cc.mouvements.length) {
    try {
      await fetch(SUPABASE_URL+'/rest/v1/mouvements_cc?compte_id=eq.'+encodeURIComponent(cc.id),
        { method:'DELETE', headers:H() });
      await _supa.upsert('mouvements_cc', cc.mouvements.map(function(m){
        return {compte_id:cc.id,date:m.date,type:m.type,montant:m.montant,note:m.note||null};
      }));
    } catch(e) { console.error('mouvements_cc:', e); }
  }
  await reloadComptes();
  await saveCompteurs(['cc']);
}

async function saveSortie(s) {
  await _writeAndRefresh('sorties', {
    id:s.id, date:s.date, type_bijou:s.typeBijou||null,
    carat:s.carat||null, poids:s.poids||0,
    nb_articles:s.nbArticles||0, motif:s.motif||null,
    commentaire:s.commentaire||null, valide_par:s.validePar||'admin'
  }, async function() {
    await reloadSorties();
    await saveCompteurs(['s']);
  });
}

async function saveDecaissement(d) {
  await _writeAndRefresh('decaissements', {
    id:d.id, date:d.date, categorie:d.categorie||null,
    description:d.description||null, montant:d.montant||0,
    saisi_par:d.saisiPar||null,
    // Sans ce rattachement, l'onglet Reprises ne retrouve pas le décaissement
    // déjà créé et réaffiche indéfiniment le bouton « Enregistrer ».
    origine_type:d.origineType||null, origine_id:d.origineId||null
  }, async function() {
    await reloadDecaissements();
    await saveCompteurs(['d']);
  });
}

async function saveReprise(r) {
  await _writeAndRefresh('reprises', {
    id:r.id, date:r.date, client:r.client||null, client_id:r.clientId||r.client_id||null,
    description:r.description||null, type_bijou:r.typeBijou||null,
    carat:r.carat||null, poids:r.poids||0,
    local:r.local||0, importe:r.importe||0,
    prix:r.prixPropose||0, note:r.note||null, photo:r.photo||null
  }, async function() {
    await reloadReprises();
    await saveCompteurs(['ac']);
  });
}

async function saveBijouArr(ba) {
  await _writeAndRefresh('bijoux_arrhes', {
    id:ba.id, date:ba.date, client:ba.client||null, client_id:ba.clientId||ba.client_id||null,
    article:ba.article||null, description:ba.description||null,
    prix_total:ba.prixTotal||0, arrhes_verse:ba.arrhesVerse||0,
    restant_du:ba.restantDu||0, date_echeance:ba.dateEcheance||null,
    statut:ba.statut||'en_cours'
  }, null);
  if (ba.mouvements && ba.mouvements.length) {
    try {
      await fetch(SUPABASE_URL+'/rest/v1/mouvements_arrhes?arrhes_id=eq.'+encodeURIComponent(ba.id),
        { method:'DELETE', headers:H() });
      await _supa.upsert('mouvements_arrhes', ba.mouvements.map(function(m){
        return {arrhes_id:ba.id,date:m.date,montant:m.montant,note:m.note||null};
      }));
    } catch(e) { console.error('mouvements_arrhes:', e); }
  }
  await reloadArrhes();
  await saveCompteurs(['ba']);
}

async function saveConnexion(c) {
  try {
    await _supa.upsert('connexions', {
      id:c.id, user_id:c.userId||null, nom:c.nom,
      role:c.role, date:c.date, heure:c.heure, action:c.action
    });
    await saveCompteurs(['cn']);
  } catch(e) { console.error('connexion:', e); }
}

async function saveCompteurs(cles) {
  if (!cles || !cles.length) return;
  try {
    await _supa.upsert('compteurs', cles.map(_ligneCompteur));
  } catch(e) {
    // Une erreur ici ne doit plus passer inaperçue : c'est elle qui a laissé
    // le compteur figé pendant des jours, avec des identifiants réattribués
    // et des lignes écrasées en silence.
    console.error('compteurs:', e);
    if (typeof showToast === 'function') {
      showToast('⚠ Numérotation non sauvegardée — prévenez l\'administrateur.');
    }
  }
}

async function nextIdSupa(prefix, key) {
  STATE.counters[key] = (STATE.counters[key]||0)+1;
  await saveCompteurs([key]);
  return prefix+'-'+String(STATE.counters[key]).padStart(4,'0');
}

// ============================================
// SUPPRESSIONS → Supabase → reload → render
// ============================================
async function deleteVente(id) {
  await _supa.deleteRow('ventes', id);
  await reloadVentes();
}
async function deleteStock(ref) {
  await _supa.deleteRow('stock', ref);
  await reloadStock();
}
async function deleteSortie(id) {
  await _supa.deleteRow('sorties', id);
  await reloadSorties();
}
async function deleteDecaissement(id) {
  await _supa.deleteRow('decaissements', id);
  await reloadDecaissements();
}
/**
 * Supprime une fiche cliente.
 *
 * Non branchee dans l'interface a ce jour. Depuis la migration 025, ses
 * ventes, comptes epargne, reprises et bijoux en arrhes la referencent par
 * `client_id` avec `on delete restrict` : la base refuse d'effacer une
 * cliente qui a un historique, et c'est voulu — sinon ces lignes pointeraient
 * un nom ne designant plus personne.
 */
async function deleteClient(id) {
  try {
    await _supa.deleteRow('clients', id);
  } catch (e) {
    if (/23503|foreign key|violates/i.test(e.message || '')) {
      throw new Error('Cette cliente a un historique (ventes, compte epargne '
        + 'ou reprise) : sa fiche ne peut pas etre supprimee.');
    }
    throw e;
  }
  await reloadClients();
}
async function deleteCompteClient(id) {
  // Supprimer les mouvements d'abord
  await fetch(SUPABASE_URL+'/rest/v1/mouvements_cc?compte_id=eq.'+encodeURIComponent(id),
    {method:'DELETE', headers:H()});
  await _supa.deleteRow('comptes_clients', id);
  await reloadComptes();
}
async function deleteReprise(id) {
  await _supa.deleteRow('reprises', id);
  await reloadReprises();
}
async function deleteBijouArr(id) {
  await fetch(SUPABASE_URL+'/rest/v1/mouvements_arrhes?arrhes_id=eq.'+encodeURIComponent(id),
    {method:'DELETE', headers:H()});
  await _supa.deleteRow('bijoux_arrhes', id);
  await reloadArrhes();
}
async function updateVente(v) {
  await saveVente(v);
}
async function updateCC(cc) {
  await saveCompteClient(cc);
}
async function updateBijouArr(ba) {
  await saveBijouArr(ba);
}
async function updateStock(s) {
  await saveStockBatch([s]);
}

// ============================================
// SUPPRESSIONS AVEC RELECTURE
// ============================================
async function deleteVente(id) {
  try {
    await _supa.deleteRow('ventes', id);
    await reloadVentes();
  } catch(e) { console.error('deleteVente:', e); showToast('Erreur suppression: '+e.message); }
}
async function deleteStock(ref) {
  try {
    await _supa.deleteRow('stock', ref);
    await reloadStock();
  } catch(e) { console.error('deleteStock:', e); }
}
async function deleteDecaissement(id) {
  try {
    await _supa.deleteRow('decaissements', id);
    await reloadDecaissements();
  } catch(e) { console.error('deleteDecaissement:', e); }
}
async function deleteCompteClient(id) {
  try {
    await fetch(SUPABASE_URL+'/rest/v1/mouvements_cc?compte_id=eq.'+encodeURIComponent(id), {method:'DELETE',headers:H()});
    await _supa.deleteRow('comptes_clients', id);
    await reloadComptes();
  } catch(e) { console.error('deleteCC:', e); }
}
async function deleteReprise(id) {
  try {
    await _supa.deleteRow('reprises', id);
    await reloadReprises();
  } catch(e) { console.error('deleteReprise:', e); }
}
// saveUtilisateur / deleteUtilisateur / reloadUtilisateurs ont été supprimées :
// écrire un mot de passe depuis le navigateur n'a plus de sens. Les comptes se
// gèrent via Supabase Auth (invitations) — voir renderGestionComptes() dans app.js.

