# Experimental Features · hypothèses · statuts · critères validation

Convention · toute feature non validée stat = expérimentale. Doit déclarer · hypothèse · métrique cible · sample requis · critère validation · critère suppression.

Audits détaillés · `docs/decisions/`. Bugs et dette · `docs/monitoring/KNOWN_ISSUES.md`.

## Features actuellement expérimentales

### NBA · shadows observabilité 2026-27
- Statut · mergés · non décisionnels · `drives_decision=false`.
- `recent_form_ema_shadow` · legacy λ vs decay-lambda · PR #243.
- `back_to_back_scale_shadow` · backend ±0.6 vs contre-factuel ±1 · PR #244.
- `data_quality_decision_shadow` · coverage legacy vs score pondéré · PR #245.
- spread shadow · recherche parity · PR #239.
- Métriques · delta décision/confidence · Brier · ROI · CLV · volume par `engine_version`.
- Critère activation · forward sample suffisant · résultat stable out-of-sample · ADR · validation créateur.
- Critère suppression · aucun signal utile / surcoût observabilité non justifié.

### MLB · garde-fou edge [5,10] (v6.94)
- Hypothèse · zone `edge_7-10` profitable (54.7% sur 64 paris cités)
- Métrique cible · hit rate ≥ 55% IC 95% borne basse > 52.4%
- Statut · IC 95% [42.6%, 66.3%] · indistinguable random · cherry-picking suspect
- Critère validation · 200+ paris zone edge_7-10 · IC borne basse > 52.4%
- Critère suppression · IC borne haute < 52.4% OU décision créateur via DECISION-003
- Référence · `docs/decisions/DECISION-003-MLB-V694-CALIBRATION-EDGE-510.md`

### Tennis · contrarian désactivé
- Hypothèse · contrarian peu fiable < 200 logs
- Statut · `recs.find(r => !r.is_contrarian)` worker.js:9522
- Critère réactivation · 200+ logs settled · cotes ≥ 3 · IC stable

### Tennis · phase Challenger poids Elo 0.22
- Hypothèse · Elo plus prédictif en Challenger qu'en Slam/Masters
- Statut · `effect_size` Elo 0.15 · signe douteux v6.95
- Critère validation · 100+ logs Challenger · effect size > 0.30

### NBA · variables backend orphelines
- Statut · code mort
- Liste · `home_back_to_back` · `away_back_to_back` · `home_last5_avg_pts` · `away_last5_avg_pts` · `confidence_penalty.score`
- Action · suppression P3 (`docs/monitoring/KNOWN_ISSUES.md`)

### MBP-CATCHUP-SETTLE · système recovery
- Hypothèse · détecter trous cron + protéger stats sans pollution
- Statut · livré PR #205 · validation prod manuelle en cours
- Critère validation · 1 semaine sans bug · stats cohérentes · OKC vs SAS détecté
- Référence · `docs/decisions/DECISION-004-MBP-CATCHUP-SETTLE-PR205.md`

### NBA · confidence_penalty.score
- Statut · toujours `null` worker.js:5317 · gates HIGH/MEDIUM penalty < 0.08/0.15 inertes
- Action · activer OU supprimer (MED-3 KNOWN_ISSUES) · décision pendante

### MLB · spread/O/U vs ML
- O/U conservé · strikeouts conservés
- ML cherry-picking suspect zone [5,10]
- Décision pendante · DECISION-003

## Features supprimées (historique)

### MLB v6.94 recalibration · suppression vars
Supprimées via worker.js:8330 ·
- `run_diff_season` · poids 0 · jugé bruit
- `babip_regression` · poids 0 · signe douteux
- `bullpen_era_diff` · poids 0 · intenable
- `home_away_split` · poids 0 · signe inversé
- `team_era_diff` · poids 0
- `park_factor` · poids 0 (recos ML · conservé O/U)

Base · 315 logs settled · v6.94. Voir `docs/engine/BETTING_LOGIC.md` MLB section.

## Hypothèses à tester (TODO P2/P3)

### Logger `pitcher_data_source` MLB
- Objectif · différencier perf quand FIP confirmé vs ERA fallback vs 4.20 ligue
- Statut · non implémenté · à ajouter dans `_mlbAnalyzeMatch`

### Version moteur · couverture cross-sport
- NBA · implémenté PR #242 · `engine_version=nba-2026.10.01-baseline` + `analysis_schema_version` dans analyses/KV/CSV/D1/health.
- MLB/Tennis · versionnement équivalent à compléter avant recalibration inter-version.

### Closing line · couverture cross-sport
- NBA MONEYLINE · implémenté PR #235 · dernier snapshot strictement pré-tip · âge maximal 20 min · statut explicite sinon indisponible.
- MLB/Tennis · couverture CLV équivalente à compléter.
- Règle · absence closing observée → "CLV non calculable" · jamais extrapoler.

### NBA · réactivation paris contrarian
- Hypothèse · viable après 200+ logs · cotes ≥ 3
- Statut · désactivé actuellement
- Critère · 200+ logs settled · IC stable

### Tennis · alerte tournoi inconnu
- Aujourd'hui · tournoi non listé dans `TENNIS_TOURNAMENTS` worker.js:6411 → fallback silencieux `phase=masters_1000`
- Action · ajouter log warn explicite · TODO P3

### Max · points joueurs à la bonne cote

- Protocole `player-points-fair-price-v1` · la projection publiée, les deux prix et l’horodatage de décision sont communs aux deux méthodes.
- Référence · règle existante d’écart de deux points. Variante · erreurs de points observées sur les 90 jours précédents, conditionnelles à la participation et pondérées selon la projection de points et de minutes. La cote minimale intègre les remboursements et vise un rendement théorique de 5 %.
- Comparaison prospective · une unité virtuelle par sélection · les refus, résultats indéterminés et matchs en attente restent visibles · un bilan par bookmaker, dont Winamax.
- Hypothèse · le filtre de prix améliore le gain net de la cohorte appariée. Premier examen à 30 dates entièrement réglées par bookmaker. Une date reste partielle si un moteur attend encore le règlement d’une ligne sélectionnée. Comparer les mises engagées, les gains nets, la baisse maximale et le gain hors des deux meilleures dates. Une incertitude trop grande prolonge l’observation. Toute révision de la règle reçoit une nouvelle version prospective.
- Mesures et paramètres exacts · `max/deployed/player-price-model.mjs` · bilan et contrôles dans `/api/player-price-study`.

- Audit du 6 décembre 2026 · sur Phoenix–Houston, 24 joueurs suivis et 11 lignes accompagnées de deux prix et deux décisions avant match. Pour chacune des 11 décisions, le filtre historique corrigé conserve les mêmes 437 observations, sur 44 matchs distincts.
- Sensibilité de l’ancienne règle DraftKings au 6 décembre avant les matchs · 71 gains et 54 pertes donnent +7,9645 unités sur 125 sélections réglées. Onze autres sélections « plus de » sont sous la ligne avec participation confirmée mais la protection blessure n’est pas établie. Sur ces 136 dossiers, le bilan va de −3,0355 unités en cas de perte des onze à +7,9645 unités si tous sont remboursés. Les autres sélections sans résultat documenté sont hors de ce calcul.
- À partir de 0.13.2, le bilan prospectif utilise les seules paires dont le marché Points est identifié sur la fiche du bookmaker ou dans la carte LineSmart des deux prix. Les paires antérieures du lecteur LineSmart restent dans l’historique horodaté. Le titre de la carte n’était pas conservé et empêche leur inclusion dans le bilan financier vérifié.
