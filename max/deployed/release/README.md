# Publier le Worker Max

Lors de l’installation des tâches privées, reprendre [la consigne d’enquête](macfly-prompt.txt) et [la consigne de contrôle](macfly-control.txt). Si l’enquête embarque le module de livraison, copier ses octets UTF-8 avec le saut de ligne final et vérifier l’empreinte du point 8. La référence d’autorisation ou de résolution d’un incident appartient au manifeste privé du lot concerné.

La livraison des rapports MacFly dispose d’un [protocole exécutable de reprise](macfly-delivery.md). Ce correctif côté émetteur ne nécessite pas de republier le Worker.

Le correctif du 26 novembre ajoute aussi la prise en charge des bulletins NBA entièrement `NOT_YET_SUBMITTED`. Cette partie est livrée par le Worker `max-independent-0.12.3`, avec les mêmes moteurs et liaisons. Les consignes privées embarquent leur utilitaire ; la publication GitHub seule ne rétablit pas un droit d’archivage de la tâche.

Le commit `16b22188e924bb9b46dfad8f0a4c2981dd01a683` archive les treize modules Cloudflare servis par la version 20 (`18e2067c-e2bc-4790-b89a-7a2ce3d299fa`). Le code à publier se trouve dans `max/deployed/`. La configuration de la PR prototype, `max/wrangler.jsonc`, référence encore une cadence de quinze minutes.

## Vérifier le paquet

Depuis la racine du dépôt, avec Node 22.13 ou supérieur, lancer `node --test max/deployed/tests/*.test.mjs`. Le point d’entrée est `quality-worker.mjs`. Le module `pdf-driver.mjs` contient le parseur du bulletin médical. Son empreinte SHA-256 dans la version 20 est `ad3b5a2ef2f9967e719bdf6c1e80dd9fd6403fb2abfcb101b62acae37909941a`.

La commande suivante produit un programme compatible avec l’action Cloudflare `execute`. Il reconstitue le multipart, lit le parseur PDF déjà déployé et vérifie tous les octets par SHA-256, sans publier de version.

```sh
python3 max/deployed/release/cloudflare-upload.py max/deployed > /tmp/verify-max.js
```

## Publier une version

Utiliser la base `manibetpromax-journal`. Y appliquer dans l’ordre les schémas `research-journal.sql`, `market-study.sql`, `study-runtime.sql`, puis `prompt-lab.sql`, `prompt-lab-score.sql`, `prompt-lab-supplements.sql`, `published-forecasts.sql`, `published-assessment.sql`, `odds-study.sql`, `learning.sql`, `player-odds-coverage.sql` et `odds-intake.sql` du même commit. Le binding D1 porte le nom `MAX_JOURNAL`. Les données préexistantes restent dans le KV `MAX_STATE`. La configuration du Worker est dans `max/deployed/wrangler.json`.

Pour une base existante déjà à la version 0.12.3, appliquer la migration additive à la fin de `odds-study.sql`, à partir de `-- Player price challenger v1.`, avant de servir la nouvelle version. Après publication, contrôler `/api/player-price-study` puis relire les deux cotes et l’heure serveur de la première décision réelle avant le coup d’envoi. Les anciennes sélections restent dans l’historique. La comparaison commence avec la première paire de prix reçue après activation.

Sur une base ayant déjà le premier garde de la version 0.13.0, rejouer cette même migration. Elle installe `player_price_pair_guard_v2` avant de retirer la première version et conserve l’heure d’activation. Les vérifications du nouveau garde sont réparties sur plusieurs instructions pour respecter la limite de profondeur SQL de D1. Vérifier ensuite que la compilation de l’insertion réussit, sans écrire de décision fictive.

```sql
EXPLAIN INSERT INTO odds_study_decisions
  (rule_id,edition_id,match_id,bookmaker,market,subject,quote_id,payload)
  SELECT NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL WHERE 0;
```

La commande suivante génère le programme d’envoi pour le connecteur. Remplacer `COMMIT_SHA` par le commit de la copie de travail propre.

```sh
python3 max/deployed/release/cloudflare-upload.py max/deployed --commit COMMIT_SHA --upload > /tmp/upload-max.js
```

Exécuter le programme sur le compte indiqué dans `wrangler.json`. Il appelle `POST /accounts/{account_id}/workers/scripts/manibetpromax-shadow/versions` et retourne l’identifiant de version. Vérifier ses liaisons et ses handlers. Pour lui affecter le trafic, appeler `POST /accounts/{account_id}/workers/scripts/manibetpromax-shadow/deployments` avec le corps ci-dessous en remplaçant `VERSION_ID`.

```json
{"strategy":"percentage","versions":[{"version_id":"VERSION_ID","percentage":100}]}
```

Vérifier le déploiement actif par relecture. L’observabilité et le cron existants sont des réglages distincts des versions. La cadence attendue est `0 */6 * * *` UTC, avec collecte MacFly à la minute 20. Le Worker publie ses lectures des marchés joueurs avec le binding producteur `MAX_RESEARCH_QUEUE`. Rattacher le Worker en tant que consommateur de la file `manibetpromax-research-ready` et relire la liste de ses consommateurs. La file livre les notifications de reçus D1 entre deux collectes. Le contrôle quotidien reste en lecture seule.

## Amorcer les éditions d’avant-match

Après activation du Worker, lire les rencontres à venir dans `/api/slate`. Pour chacune, envoyer une notification privée `{"type":"publish_forecast","match_id":"IDENTIFIANT_ESPN"}` dans la file existante. Vérifier `published_at < tip` dans `published_forecasts` et retrouver l’édition dans `/api/game?id=IDENTIFIANT_ESPN`. L’horodatage de publication provient de D1.

Après vérification des éditions, la notification unique `{"type":"bootstrap_observed_odds","date":"AAAAMMJJ"}` relève le tableau ESPN de la journée et les offres joueurs disponibles. La cadence normale reprend ensuite les deux opérations. Les observations portant sur un match déjà commencé sont exclues.

## Contrôler la collecte et le règlement des points joueurs

Sur la version 0.13.1, installer les ajouts de schéma `player_price_result_checks` dans `odds-study.sql` et `macfly_odds_report_checks` dans `odds-intake.sql` avant d’activer le Worker. Vérifier la version servie puis installer les deux déclencheurs UTC définis dans `wrangler.json`. En cas de retour à 0.13.0, retirer d’abord le déclencheur du quart d’heure. Cette ancienne version traite tout déclencheur comme un passage sportif.

- Le passage sportif reste à `0 */6 * * *`. Les fenêtres peuvent être préparées douze heures avant le match. La collecte des prix joueurs commence au plus tôt six heures avant l’entre-deux.
- Le passage technique à `7,22,37,52 * * * *` vérifie les réceptions MacFly encore exploitables et les fenêtres manquantes à partir des éditions déjà publiées. La file reprend les travaux éligibles dans leur délai initial.
- Dans `/api/player-price-study`, rapprocher pour chaque match les joueurs suivis, les paires de prix observées et les décisions. Pour Winamax, rapprocher les déclarations des rapports MacFly et les doubles reçus. Une fiche non consultée laisse la couverture inconnue.
- Dans `/api/health`, consulter `sources.player_price_result_replay` après un passage sportif. Dans le bilan comparatif, une journée est entièrement réglée quand toutes ses lignes sélectionnées ont un résultat pour chaque moteur qui les a retenues. Une issue dont le règlement du bookmaker reste inconnu doit rester identifiable.

La version 0.13.2 conserve le libellé de la carte Points et la version de lecture avec les deux reçus LineSmart. Les indicateurs de rendement prospectif et les 30 journées de référence proviennent du sous-ensemble `market_verified`. Les anciennes paires restent datées et consultables. Pour la rencontre Clippers–Minnesota du 6 décembre, le script [repair-clippers-20261206.sql](repair-clippers-20261206.sql) archive l’état du premier relevé en échec avant de rendre de nouveau la fenêtre éligible. Il vérifie le match, l’horaire, l’état de la fenêtre et l’absence de tout prix joueur déjà enregistré.
