# Prompt : un « Échéancier » pour une personne salariée

> Deux versions. **A (recommandée)** : partir d'une copie du dépôt existant et l'adapter.
> **B** : reconstruire de zéro. Remplace tout ce qui est entre ⟦ ⟧ avant d'envoyer.
> À coller dans Claude Code, dans une copie du dépôt (A) ou un dossier vide (B).

---

## Version A : adapter le dépôt existant (recommandée)

```
Ce dossier est une copie du dépôt « echeancier » : un outil de trésorerie conçu pour une
micro-entrepreneuse (un seul index.html, sans dépendance, données dans le navigateur, compte en ligne
Supabase facultatif, connexion bancaire Enable Banking facultative, déploiement GitHub Pages bloqué
si tests/run.sh échoue).

But : en faire l'outil de ⟦prénom⟧, qui est SALARIÉ·E. Lis git log en entier avant de toucher au
code : chaque commit corrige un vrai cas, et ce que tu gardes doit garder ces corrections.

1. Interroge-moi d'abord, une question à la fois (liste « Questions » plus bas). Rédige ensuite un
   cahier des charges court dans docs/specs/ et fais-le-moi valider avant de coder.

2. RETIRE ce qui ne concerne que l'indépendance : URSSAF, TVA, versement libératoire, réserve
   d'impôt sur chaque encaissement (splitIncome et tout ce qui en dépend), paiements clients,
   « à encaisser pour couvrir », simulateur d'encaissement, CA par trimestre, onglet Compta,
   aides pro de aides.json, réglages d'activité BIC/BNC. Retire proprement : migrate() doit
   convertir les anciennes données sans erreur, et chaque retrait passe par les tests.

3. GARDE (c'est le plus difficile à refaire) : sécurité des données, synchro en ligne et gestion
   des divergences, import CSV et dédoublonnage, liaison bancaire, catégorisation, registre
   d'abonnements, détection des anomalies, budget par enveloppes, envies, projection, export .ics, PWA.

4. AJOUTE la logique salariée (section « Modèle salarié » plus bas).

5. Rends paramétrable ou retire tout ce qui est propre à la personne d'origine : banques en dur
   (BNP, Crédit Agricole) à l'import, à la liaison et dans les textes d'aide ; catégorie « Syndic »
   (seulement si copropriétaire) ; PROFILE_TAGS ; ORIGIN / REDIRECT / ALLOWED_USER_ID dans
   supabase/functions/bank ; CLOUD dans index.html ; URL du site dans README, LISEZMOI et manifest ;
   données d'exemple ; offres.json et aides.json.

6. Nouveau projet Supabase et nouvelle app Enable Banking au nom de ⟦prénom⟧, jamais ceux
   d'origine. Donne-moi les étapes une par une, en français simple.

Les règles « Non négociable » et « Pièges connus » plus bas s'appliquent.
```

---

## Version B : reconstruire de zéro

```
Tu es mon développeur. Tu construis pour ⟦prénom⟧, salarié·e, un outil personnel de trésorerie en
français, tutoiement, langage simple. La question à laquelle il répond :
« Combien je peux dépenser d'ici ma prochaine paie sans me mettre en danger, compte tenu de tout ce
qui va tomber, y compris les grosses dépenses de l'année ? »

Commence par l'entretien (« Questions »), puis un cahier des charges court dans docs/specs/ que je
valide, puis code par lots, en me faisant tester chaque lot avant le suivant.

TECHNIQUE
- Un seul index.html (HTML + CSS + JS), aucune dépendance de build, aucun serveur obligatoire.
  Ouvrable en double-clic ET publié sur GitHub Pages. Installable (manifest, icônes, service worker
  réseau d'abord avec copie hors ligne). Mobile d'abord (barre d'onglets en bas), clair/sombre.
- Dépôt PUBLIC : aucune donnée personnelle dans le code, les tests ou les commits. .gitignore bloque
  *.json sauf les fichiers publics explicitement autorisés. Les données de ⟦prénom⟧ entrent par un
  fichier « ajout » importé dans l'appli ou par le compte en ligne, jamais par le dépôt.

LOTS
Lot 1 — Échéancier et « Tu peux dépenser » (voir « Modèle salarié »), projection jusqu'à 3 paies,
         rubrique « À vérifier » qui regroupe les alertes, export .ics (rappel J-3).
Lot 2 — Import CSV des relevés de ses banques (formats réels à tester), dépenses par catégorie,
         abonnements détectés, frais bancaires, habitudes, anomalies.
Lot 3 — Budget par enveloppes et envies.
Lot 4 — Compte en ligne Supabase.
Lot 5 — Connexion bancaire FACULTATIVE (Enable Banking via une fonction Supabase, clé privée côté
         serveur uniquement, lecture seule, réservée à l'utilisateur autorisé, CORS limité au site).
         Vérifie d'abord les conditions d'Enable Banking pour un usage personnel.
Lot 6 — offres.json public (alternatives moins chères aux abonnements, avec source et date, sans
         donnée perso) et une routine qui le met à jour chaque mois, ou rien si personne ne le fera.
```

---

## Blocs communs (à coller à la suite de A ou de B)

```
QUESTIONS (une à la fois)
- Salaire net : montant, jour de versement, fixe ou variable ? 13e mois, primes, heures sup,
  intéressement / participation (et où ils vont : PEE, compte courant) ?
- Titres-restaurant ou carte repas (Swile, Edenred…) : montant mensuel ?
- Notes de frais avancées puis remboursées par l'employeur ?
- Banques et comptes (courant, joint, livrets), découvert autorisé ?
- Logement : locataire ou propriétaire, crédit, copropriété, taxe foncière ?
- Crédits en cours, paiements en plusieurs fois, dettes envers des proches ?
- Impôt : taux de prélèvement à la source, réductions/crédits d'impôt (emploi à domicile, dons,
  garde d'enfant), revenus non salariaux (location, épargne) ?
- Ce qui l'inquiète le plus, ce dont elle/il a envie, appareils et navigateur, compte en ligne oui/non,
  connexion bancaire oui/non.

MODÈLE SALARIÉ
- Le cycle de référence est de paie à paie, pas le mois civil : « reste à vivre jusqu'au ⟦jour de
  paie⟧ ». Le budget mensuel se cale sur ce cycle.
- Disponible = solde − échéances jusqu'à la prochaine paie − part lissée des grosses dépenses
  ponctuelles de l'année (taxe foncière, assurance annuelle, vacances…) − coussin.
  Le découvert autorisé n'est PAS de l'argent disponible : affiche-le à part, en alerte.
- Salaire = rentrée récurrente attendue ; signale si elle n'est pas arrivée au jour habituel ou si son
  montant change nettement. Primes / 13e mois : rentrées ponctuelles, jamais comptées avant d'être
  confirmées.
- Impôt sur le revenu : le prélèvement à la source est déjà retiré du salaire net, ne le déduis PAS une
  seconde fois. Gère à part : la régularisation de fin d'été (solde à payer ou remboursement),
  l'avance de janvier sur les réductions/crédits d'impôt et son solde de l'été, et les acomptes sur
  revenus non salariaux. Vérifie le calendrier exact de l'année en cours sur impots.gouv.fr.
- Titres-restaurant : un solde séparé, jamais mélangé au compte courant.
- Notes de frais : une dépense avancée + une rentrée attendue liée ; alerte si le remboursement tarde.
- Budget : charges à date = échéances récurrentes ramenées au mois (aucune double saisie) ;
  enveloppes sans date (provisions annuelles lissées, courant, épargne) ; « reste après charges » ;
  « tu tiens jusqu'au » si le salaire s'arrêtait ; épargne de précaution en mois de dépenses.
- Envies : date à laquelle chacune devient abordable sans entamer le coussin.

NON NÉGOCIABLE : NE JAMAIS PERDRE DE DONNÉES
- localStorage, format versionné (DATA_VERSION) avec migrate() testée pour chaque version.
- Une page plus ancienne qui lit des données plus récentes passe en LECTURE SEULE au lieu d'écraser.
- Copie de secours quotidienne dans le navigateur (7 jours), sauvegarde .json manuelle + rappel tous
  les 14 jours, sauvegarde automatique dans un fichier (File System Access) sur Chrome/Edge.
- « Ajouter depuis un fichier » FUSIONNE (jamais remplacer), ignore les doublons, annonce le décompte.
- Compte en ligne (Supabase, lien magique par e-mail en PKCE, RLS une ligne par utilisateur, table
  d'historique des 60 dernières versions par trigger) : écriture conditionnelle sur un numéro de
  révision ; en cas de divergence entre l'appareil et la version en ligne, un bandeau demande laquelle
  garder ; rien n'est écrasé sans choix, l'autre part en copie de secours.
- tests/data-safety.html en Chrome headless (tests/run.sh) ; le déploiement GitHub Pages (GitHub
  Actions) ne part QUE si les tests passent. Les écritures en base échouent bruyamment.

PIÈGES CONNUS (un test pour chacun)
- Achat par carte en devise avec commission : un achat, pas des frais bancaires.
- Prélèvement en plusieurs lignes le même jour (prêt en 2 parties) : une seule échéance.
- Paiement en plusieurs fois (Klarna, Alma, Oney…) : du crédit, pas un abonnement.
- Virements entre ses propres comptes : ni dépense ni rentrée.
- Modifier le montant d'une série ne change que l'avenir. Un prélèvement automatique est compté payé
  une fois le solde mis à jour après sa date (pas de double déduction).
- Moyennes sur mois complets uniquement ; chaque banque annualisée sur la durée réelle de son
  historique (certaines ne donnent que 90 jours). Périodes atypiques exclues des moyennes.
- Lien magique valable seulement dans le navigateur qui l'a demandé : le dire à l'écran.
- API bancaire : un 422 n'est pas un accès expiré ; demander l'historique long puis redescendre.
- Plus de 1 000 opérations affichées sans figer (cache de catégorie et de commerçant).

CHIFFRES OFFICIELS
Aucun taux ni calendrier de mémoire : vérifie sur impots.gouv.fr / service-public.fr, mets la source
et la date en commentaire, rends-les modifiables dans Réglages. Affiche que ce sont des estimations.

LIVRAISON
README court ; LISEZMOI.txt pas à pas pour quelqu'un qui n'est pas technique (ouvrir, installer sur
téléphone, compte en ligne, sauvegarde, import de relevés, limites). Commits petits, en français.
Dis-moi franchement ce qui n'est pas fait ou pas vérifié.
```
