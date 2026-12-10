-- ============================================================================
-- 046 — « À la livraison » ne met rien en caisse avant la livraison
-- ============================================================================
-- Demandé le 2026-12-10 : « pour les paiements a la livraison il faut une
-- option de valider l'encaissement apres la livraison, des fois la commande
-- peut etre annulee aussi avant de le compte en caisse ».
--
-- CE QUI N'ALLAIT PAS. Le modèle sait déjà porter une vente dont l'argent
-- n'est pas entré : `acompte = 0`, `restant = montant`, et la caisse se
-- calcule sur `acompte - paye_par_compte`. Rien à inventer de ce côté.
--
-- Le défaut était en amont, dans la saisie : « acompte laissé vide = vente
-- soldée ». Une commande « à la livraison » part donc avec un acompte égal au
-- total, et l'argent est compté dans le tiroir LE JOUR DE LA COMMANDE, avant
-- que le bijou n'existe. Mesuré le 2026-12-10 : une vente dans ce cas,
-- 50 000 F, enregistrée soldée.
--
-- « À la livraison » veut dire QUE RIEN N'EST ENTRÉ. Si la cliente verse une
-- partie aujourd'hui, ce n'est pas une commande à la livraison : c'est un
-- acompte, avec le moyen de paiement réellement reçu. On REFUSE donc, on
-- n'ignore pas — même raisonnement que le poids refusé en mode « articles »
-- (migration 044) : ignorer l'acompte écrirait une facture qui ne dit pas
-- ce qui s'est passé.
--
-- LA CONTRAINTE EST DANS LA FONCTION, PAS SUR LA TABLE. Un `check` sur
-- `ventes` aurait refusé l'historique — exactement ce que la 043 avait
-- rencontré avec `stock_ref`. La vente de 50 000 F déjà en base n'est pas
-- touchée : c'est à un humain de dire si elle a été livrée et payée.
--
-- L'ENCAISSEMENT À LA LIVRAISON N'A BESOIN D'AUCUNE FONCTION NOUVELLE.
-- `enregistrer_paiement_vente()` fait déjà exactement cela : elle vérifie le
-- rôle, l'organisation, refuse une vente annulée, refuse plus que le restant
-- dû, réserve sa clé de geste, et accepte `p_paiement` — donc le moyen de
-- paiement réellement encaissé remplace « à la livraison » au moment où
-- l'argent entre. Une seconde fonction d'argent aurait été « une table, trois
-- fonctions d'écriture ».
--
-- CE QUI MANQUAIT VRAIMENT EN SQL : l'annulation. Annuler une vente est un
-- `update` sur `ventes`, et `ventes_upd` est réservée à `proprietaire` et
-- `admin`. Or une commande sur laquelle rien n'a été encaissé n'a rien à
-- défaire en caisse : l'annuler est un geste de comptoir. Décidé le
-- 2026-12-10 avec la propriétaire.
--
-- On n'élargit donc PAS `ventes_upd` — ouvrir l'UPDATE pour permettre
-- l'annulation autoriserait aussi la modification du montant par la vendeuse.
-- Une fonction, pas une permission.
--
-- ⚠ CE QUE CETTE MIGRATION NE FAIT PAS : rendre l'article au stock. Annuler
-- une vente n'a jamais restitué le stock dans ce projet (`restituerStock()`
-- n'a aucun appelant, vérifié le 2026-11-12), et le faire ici seulement
-- créerait deux comportements d'annulation. À traiter à part, pour les deux
-- chemins à la fois.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1. enregistrer_vente() — une commande « à la livraison » ne porte pas
--    d'acompte. Seul ajout : le bloc signalé plus bas.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.enregistrer_vente(p_vente json, p_lignes json, p_cle uuid DEFAULT NULL::uuid)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_org     uuid := app.current_org();
  v_rejeu   json;
  v_out     json;
  v_cli     text    := nullif(trim(p_vente ->> 'clientId'), '');
  v_nom     text;
  v_date    text    := coalesce(nullif(p_vente ->> 'date', ''),
                                to_char(now(), 'YYYY-MM-DD'));
  v_paie    text    := coalesce(nullif(p_vente ->> 'paiement', ''), 'especes');
  v_acompte integer := coalesce((p_vente ->> 'acompte')::integer, 0);
  v_note    text    := nullif(p_vente ->> 'noteComplement', '');
  v_cc      text    := nullif(trim(p_vente ->> 'compteId'), '');
  v_mc      integer := coalesce((p_vente ->> 'montantCompte')::integer, 0);
  v_esp     integer := coalesce((p_vente ->> 'espece')::integer, 0);
  v_solde   integer;
  v_compte  record;
  v_total   integer := 0;
  v_nb      integer;
  v_id      text;
  v_fac     text;
  v_gere    boolean;
  v_poids   boolean;
  e         record;
  s         record;
  v_prov    text;
  v_desc    text;
begin
  if v_org is null
     or not app.has_role('proprietaire','admin','gestionnaire','vendeur') then
    return json_build_object('ok', false, 'erreur', 'Non autorisé.');
  end if;
  if not app.org_active() then
    return json_build_object('ok', false, 'erreur',
      'Abonnement expiré ou boutique suspendue : la saisie est fermée.');
  end if;

  select coalesce(o.gestion_stock, true), coalesce(o.stock_par_poids, true)
    into v_gere, v_poids
    from public.organisations o where o.id = v_org;
  v_gere  := coalesce(v_gere, true);
  v_poids := coalesce(v_poids, true);

  if v_cli is null then
    return json_build_object('ok', false, 'erreur', 'Choisissez la cliente.');
  end if;
  select c.nom into v_nom
    from public.clients c
   where c.organisation_id = v_org and c.id = v_cli;
  if v_nom is null then
    return json_build_object('ok', false, 'erreur',
      'Cliente introuvable dans cette boutique : ' || v_cli);
  end if;

  -- L'EPARGNE, verifiee dans LES DEUX SENS : un code `compte…` sans compte
  -- ecrirait une vente payee avec de l'argent jamais preleve ; un compte sans
  -- code `compte…` preleverait sans que la facture le dise.
  if v_cc is null and v_paie like 'compte%' then
    return json_build_object('ok', false, 'erreur',
      'Paiement sur épargne demandé sans compte.');
  end if;
  if v_cc is not null then
    if v_paie not like 'compte%' then
      return json_build_object('ok', false, 'erreur',
        'Un compte épargne est fourni mais le moyen de paiement ne le dit pas.');
    end if;

    select * into v_compte from public.comptes_clients
     where id = v_cc and organisation_id = v_org and actif;
    if not found then
      return json_build_object('ok', false, 'erreur',
        'Compte épargne introuvable ou clôturé.');
    end if;

    -- Quand les deux sources d'identite divergent, on REFUSE plutot que d'en
    -- choisir une : prendre celle du compte masquerait une erreur de compte,
    -- prendre celle de la vente debiterait l'epargne de quelqu'un d'autre.
    if coalesce(v_compte.client_id, '') <> v_cli then
      return json_build_object('ok', false, 'erreur',
        'Ce compte épargne n''appartient pas à la cliente choisie.');
    end if;

    if v_mc < 0 or v_esp < 0 then
      return json_build_object('ok', false, 'erreur',
        'Les montants versés ne peuvent pas être négatifs.');
    end if;

    v_solde := app.solde_epargne(v_org, v_cc);
    if v_mc > v_solde then
      return json_build_object('ok', false, 'erreur',
        'Solde insuffisant : ' || v_solde || ' disponible, ' || v_mc || ' demandé.');
    end if;
  end if;

  if p_lignes is null or json_typeof(p_lignes) <> 'array'
     or json_array_length(p_lignes) = 0 then
    return json_build_object('ok', false, 'erreur',
      'Une facture porte au moins un article.');
  end if;
  if json_array_length(p_lignes) > 50 then
    return json_build_object('ok', false, 'erreur',
      'Cinquante articles au maximum sur une facture.');
  end if;

  for e in
    select (x.value ->> 'description')                            as description,
           nullif(x.value ->> 'stockRef', '')                     as stock_ref,
           coalesce((x.value ->> 'poids')::double precision, 0)   as poids,
           coalesce((x.value ->> 'nbArticles')::integer, 0)       as nb_articles,
           coalesce((x.value ->> 'montant')::integer, 0)          as montant,
           x.ord                                                  as ligne
      from json_array_elements(p_lignes) with ordinality x(value, ord)
  loop
    if v_gere and e.stock_ref is null then
      return json_build_object('ok', false, 'erreur',
        'Ligne ' || e.ligne || ' : choisissez un article de l''inventaire.');
    end if;
    if not v_gere and e.stock_ref is not null then
      return json_build_object('ok', false, 'erreur',
        'Ligne ' || e.ligne || ' : cette boutique ne gère pas de stock.');
    end if;
    if v_gere and not v_poids and e.poids > 0 then
      return json_build_object('ok', false, 'erreur',
        'Ligne ' || e.ligne || ' : cette boutique compte son stock en pièces, '
        || 'pas en grammes.');
    end if;
    if e.montant < 0 then
      return json_build_object('ok', false, 'erreur',
        'Ligne ' || e.ligne || ' : le montant ne peut pas être négatif.');
    end if;
    if e.poids < 0 or e.nb_articles < 0 then
      return json_build_object('ok', false, 'erreur',
        'Ligne ' || e.ligne || ' : poids et nombre d''articles ne peuvent pas être négatifs.');
    end if;
    if e.stock_ref is null and coalesce(trim(e.description), '') = '' then
      return json_build_object('ok', false, 'erreur',
        'Ligne ' || e.ligne || ' : décrivez l''article — c''est ce qui s''imprime sur la facture.');
    end if;
    v_total := v_total + e.montant;
  end loop;

  if v_total <= 0 then
    return json_build_object('ok', false, 'erreur',
      'Le total de la facture doit être supérieur à zéro.');
  end if;

  -- L'ACOMPTE SE CALCULE sur le chemin epargne : la part prise sur le compte
  -- plus ce que la cliente verse aujourd'hui. Le croire sur parole aurait
  -- permis d'annoncer une vente soldee sans rien prelever.
  if v_cc is not null then
    v_acompte := v_mc + v_esp;
  end if;
  if v_acompte < 0 or v_acompte > v_total then
    return json_build_object('ok', false, 'erreur',
      'Le total versé dépasse le prix de la facture.');
  end if;

  -- ======================= AJOUT DE LA 046 ============================
  -- « À LA LIVRAISON » VEUT DIRE QUE RIEN N'EST ENTRÉ.
  --
  -- Le formulaire lit un acompte vide comme « soldé » : sans ce refus, une
  -- commande à la livraison arrive ici avec acompte = total, et la caisse
  -- compte l'argent le jour de la commande. On refuse plutot que de remettre
  -- l'acompte a zero en silence : une vendeuse qui a vraiment encaisse
  -- quelque chose doit le dire avec le moyen de paiement recu, sinon la
  -- facture ne raconte pas ce qui s'est passe.
  if v_paie = 'livraison' and v_acompte <> 0 then
    return json_build_object('ok', false, 'erreur',
      'Une commande « à la livraison » ne porte pas d''acompte : rien n''entre '
      || 'en caisse avant la livraison. Si la cliente verse quelque chose '
      || 'aujourd''hui, choisissez le moyen de paiement réellement reçu.');
  end if;
  -- ====================== FIN AJOUT DE LA 046 =========================

  for e in
    select nullif(x.value ->> 'stockRef', '')                        as ref,
           sum(coalesce((x.value ->> 'poids')::double precision, 0)) as poids,
           sum(coalesce((x.value ->> 'nbArticles')::integer, 0))     as nb
      from json_array_elements(p_lignes) x
     where nullif(x.value ->> 'stockRef', '') is not null
     group by 1
  loop
    select st.nom, st.poids_total_g, st.qty into s
      from public.stock st
     where st.organisation_id = v_org and st.ref = e.ref;
    if not found then
      return json_build_object('ok', false, 'erreur',
        'Article introuvable dans l''inventaire : ' || e.ref);
    end if;
    if e.poids > coalesce(s.poids_total_g, 0) then
      return json_build_object('ok', false, 'erreur',
        'Poids insuffisant pour ' || coalesce(s.nom, e.ref) || ' (disponible : '
        || round(coalesce(s.poids_total_g,0)::numeric, 2) || ' g).');
    end if;
    if e.nb > coalesce(s.qty, 0) then
      return json_build_object('ok', false, 'erreur',
        'Articles insuffisants pour ' || coalesce(s.nom, e.ref) || ' (disponible : '
        || coalesce(s.qty, 0) || ').');
    end if;
  end loop;

  -- Plus aucun refus sous cette ligne.
  v_rejeu := app.geste_reserver(v_org, p_cle, 'enregistrer_vente');
  if v_rejeu is not null then return v_rejeu; end if;

  v_id  := public.prochain_id('v',   'V',   4);
  v_fac := public.prochain_id('fac', 'FAC', 4);

  insert into public.ventes
    (id, date, client, client_id, description, paiement, montant, acompte,
     restant, num_facture, note_complement, organisation_id, cle_geste,
     poids, local, importe, compte_client_id, paye_par_compte)
  values
    (v_id, v_date, v_nom, v_cli, '(lignes)', v_paie, v_total, v_acompte,
     v_total - v_acompte, v_fac, v_note, v_org, p_cle, 0, 0, 0,
     v_cc, case when v_cc is null then 0 else v_mc end);

  for e in
    select (x.value ->> 'description')                            as description,
           nullif(x.value ->> 'stockRef', '')                     as stock_ref,
           nullif(x.value ->> 'typeBijou', '')                    as type_bijou,
           nullif(x.value ->> 'carat', '')                        as carat,
           nullif(x.value ->> 'provenance', '')                   as provenance,
           coalesce((x.value ->> 'poids')::double precision, 0)   as poids,
           coalesce((x.value ->> 'nbArticles')::integer, 0)       as nb_articles,
           coalesce((x.value ->> 'montant')::integer, 0)          as montant,
           x.ord                                                  as ligne
      from json_array_elements(p_lignes) with ordinality x(value, ord)
  loop
    if e.stock_ref is not null then
      select st.nom, st.type_bijou, st.carat, st.provenance into s
        from public.stock st
       where st.organisation_id = v_org and st.ref = e.stock_ref;
      v_desc := coalesce(nullif(trim(e.description), ''), s.nom, e.stock_ref);
      v_prov := s.provenance;
      insert into public.vente_lignes
        (organisation_id, vente_id, ligne, stock_ref, description,
         type_bijou, carat, poids, local, importe, nb_articles, montant)
      values
        (v_org, v_id, e.ligne, e.stock_ref, v_desc,
         s.type_bijou, s.carat, e.poids,
         case when v_prov = 'local'   then e.poids else 0 end,
         case when v_prov = 'importe' then e.poids else 0 end,
         e.nb_articles, e.montant);
    else
      insert into public.vente_lignes
        (organisation_id, vente_id, ligne, stock_ref, description,
         type_bijou, carat, poids, local, importe, nb_articles, montant)
      values
        (v_org, v_id, e.ligne, null, trim(e.description),
         e.type_bijou, e.carat, e.poids,
         case when e.provenance = 'local'   then e.poids else 0 end,
         case when e.provenance = 'importe' then e.poids else 0 end,
         e.nb_articles, e.montant);
    end if;
  end loop;

  select count(*) into v_nb
    from public.vente_lignes
   where organisation_id = v_org and vente_id = v_id;

  perform app.vente_resumer(v_org, v_id);

  -- LE DEBIT, par le seul endroit qui retire de l'argent d'un compte. Le
  -- solde a ete verifie au-dessus de la reservation ; ici on ecrit.
  if v_cc is not null and v_mc > 0 then
    v_solde := app.debiter_epargne(v_org, v_cc, v_mc, v_date,
                 'Vente ' || v_id || ' — '
                 || (select description from public.ventes
                      where organisation_id = v_org and id = v_id));
  end if;

  for e in
    select l.stock_ref as ref, sum(l.poids) as poids, sum(l.nb_articles) as nb
      from public.vente_lignes l
     where l.organisation_id = v_org and l.vente_id = v_id
       and l.stock_ref is not null
     group by l.stock_ref
  loop
    update public.stock st
       set poids_total_g = coalesce(st.poids_total_g, 0) - e.poids,
           qty           = coalesce(st.qty, 0) - e.nb,
           updated_at    = now()
     where st.organisation_id = v_org and st.ref = e.ref
       and coalesce(st.poids_total_g, 0) >= e.poids
       and coalesce(st.qty, 0)           >= e.nb;
    if not found then
      raise exception
        'Stock devenu insuffisant pour % pendant l''enregistrement. Rien n''a été écrit.',
        e.ref;
    end if;
  end loop;

  v_out := json_build_object('ok', true, 'id', v_id, 'numFacture', v_fac,
                             'montant', v_total, 'acompte', v_acompte,
                             'restant', v_total - v_acompte, 'lignes', v_nb,
                             'paye_par_compte', case when v_cc is null then 0 else v_mc end,
                             'entre_en_caisse', case when v_cc is null then null else v_esp end,
                             'nouveau_solde_compte', v_solde);
  perform app.geste_resultat(v_org, p_cle, v_out);
  return v_out;
end $function$;


-- ---------------------------------------------------------------------------
-- 2. annuler_commande_non_encaissee() — la vendeuse peut défaire ce qui
--    n'a rien encaissé, et rien d'autre.
-- ---------------------------------------------------------------------------
-- `ventes_upd` reste réservée à `proprietaire` et `admin` : ouvrir l'UPDATE
-- pour permettre l'annulation aurait aussi ouvert la modification du montant,
-- de la cliente et de l'acompte. Une fonction, pas une permission.
--
-- LE SEUL VERROU EST `acompte = 0`, et il suffit : une vente sans acompte
-- n'est entrée dans aucune caisse (`encaisseReel` vaut `acompte -
-- paye_par_compte`), donc l'annuler ne déplace pas un franc. Dès qu'un franc
-- a été encaissé, l'annulation passe par le remboursement de
-- `confirmerRemboursement()`, qui crée le décaissement correspondant —
-- réservé à l'administratrice, et c'est voulu : il fait sortir de l'argent.
--
-- `restant = 0` à l'annulation : il n'y a plus rien à réclamer. C'est ce que
-- fait déjà le chemin administrateur.
CREATE OR REPLACE FUNCTION public.annuler_commande_non_encaissee(
  p_vente_id text,
  p_motif    text DEFAULT NULL::text,
  p_cle      uuid DEFAULT NULL::uuid)
 RETURNS json
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_org   uuid := app.current_org();
  v_vente record;
  v_rejeu json;
  v_out   json;
  v_motif text := coalesce(nullif(trim(p_motif), ''), 'Commande annulée');
begin
  if v_org is null
     or not app.has_role('proprietaire','admin','gestionnaire','vendeur') then
    return json_build_object('ok', false, 'erreur', 'Non autorisé.');
  end if;
  if not app.org_active() then
    return json_build_object('ok', false, 'erreur', 'Boutique suspendue.');
  end if;

  -- Le filtre d'organisation est DANS la requête : une fonction SECURITY
  -- DEFINER contourne RLS, donc elle filtre elle-même. Et les clés primaires
  -- sont composées : `V-0001` existe dans chaque boutique.
  select * into v_vente from public.ventes
   where id = p_vente_id and organisation_id = v_org;
  if not found then
    return json_build_object('ok', false, 'erreur', 'Vente introuvable.');
  end if;
  if coalesce(v_vente.annulee, false) then
    return json_build_object('ok', false, 'erreur', 'Cette vente est déjà annulée.');
  end if;

  if coalesce(v_vente.acompte, 0) <> 0 then
    return json_build_object('ok', false, 'erreur',
      'Cette vente a déjà encaissé ' || coalesce(v_vente.acompte, 0)
      || ' F : son annulation passe par un remboursement, réservé à '
      || 'l''administratrice.');
  end if;

  -- Plus aucun refus sous cette ligne : un refus posé plus bas brûlerait la
  -- clé, et la personne s'entendrait répondre « geste déjà lancé » pour un
  -- geste qui n'a rien écrit.
  v_rejeu := app.geste_reserver(v_org, p_cle, 'annuler_commande_non_encaissee');
  if v_rejeu is not null then return v_rejeu; end if;

  update public.ventes
     set annulee       = true,
         annulee_le    = now(),
         annulee_motif = v_motif,
         restant       = 0
   where id = p_vente_id and organisation_id = v_org;

  v_out := json_build_object('ok', true, 'id', p_vente_id, 'motif', v_motif);
  perform app.geste_resultat(v_org, p_cle, v_out);
  return v_out;
end $function$;

-- Le `grant` dit qui peut frapper à la porte ; le contrôle de rôle dans le
-- corps dit qui entre.
revoke all on function public.annuler_commande_non_encaissee(text, text, uuid)
  from public, anon;
grant execute on function public.annuler_commande_non_encaissee(text, text, uuid)
  to authenticated;
