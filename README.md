# Budget

Outil de budget personnel pour une personne salariée : « combien je peux dépenser d'ici ma prochaine paie », budget par enveloppes, projets (gros achats, cadeaux, envies), abonnements et anomalies.

Point de départ : [l'Échéancier d'Anna](https://github.com/annabalaguy/echeancier) (outil de trésorerie pour micro-entrepreneuse), repris avec son accord et adapté à un salarié.

- Un seul fichier (`index.html`), aucune dépendance, installable sur téléphone et ordinateur.
- **Dépôt public : aucune donnée personnelle dans le code, les tests ou les commits.** Les données vivent dans le navigateur et dans le compte en ligne (Supabase), jamais ici.
- La mise en ligne (GitHub Pages) ne part que si les tests de sécurité des données passent (`tests/run.sh`).
- Pas d'IA au quotidien : catégorisation par règles, qui retient les corrections.
