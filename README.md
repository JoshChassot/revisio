# Revisio

Application de bureau pour réviser avec des **flashcards** et des **quiz**. Les decks sont rangés dans l'appli avec des **collections** (imbriquables) et des **tags**, indépendamment des dossiers du disque. On importe et exporte des decks en **JSON**, et **Claude** peut créer des decks à partir d'un PDF.

Windows, macOS et Linux. Interface en français et en anglais.

## Fonctions

- **Bibliothèque** : arbre de collections, tags, filtre Flashcards / Quiz, tri, recherche dans tout le contenu, decks récents.
- **Flashcards** : retourner la carte, « À revoir » (la carte revient plus tard) ou « Je savais », annulation, recto/verso inversés, filtres Tout / À revoir / Non vues / Favoris.
- **Quiz** : choix unique, choix multiples, vrai/faux, mélange des questions et des réponses, mode examen chronométré, pause et reprise, corrigé, « Refaire les erreurs », historique des tentatives.
- **Édition** : créer, modifier, supprimer cartes, questions, decks et collections dans l'appli.
- **Import / export JSON** : glisser-déposer, plusieurs fichiers d'un coup, anciens formats acceptés, gestion des doublons (remplacer en gardant la progression, copie, ignorer). Export d'un deck, d'une collection (en dossiers) ou de toute la bibliothèque.
- **Onglet Instructions** : le format JSON en bref, des exemples et un bouton « Copier pour une IA ».
- **Claude** :
  - avec une **clé API** : on glisse un PDF dans Revisio, Claude crée les decks, on les vérifie avant l'import ;
  - avec **Claude Desktop** (abonnement Claude) : Revisio s'ajoute comme connecteur, on demande les decks à Claude et ils arrivent dans Revisio tout seuls.
- **Confort** : raccourcis clavier, thème clair/sombre, sauvegarde complète en un fichier, copie automatique quotidienne de la bibliothèque.

## Installation

Télécharge l'installeur de ton système (voir *Compiler* plus bas, ou les *Releases* du dépôt GitHub) :

- Windows : `Revisio_x.y.z_x64-setup.exe` (recommandé) ou `.msi`
- macOS : `.dmg`
- Linux : `.AppImage` ou `.deb`

Les données sont stockées sur l'ordinateur dans un seul fichier SQLite :

- Windows : `%USERPROFILE%\.revisio\revisio.db`
- macOS : `~/Library/Application Support/ch.revisio.desktop/revisio.db`
- Linux : `~/.local/share/ch.revisio.desktop/revisio.db`

Sous Windows, la bibliothèque n'est volontairement pas dans `AppData`. Claude Desktop installé depuis le Microsoft Store est un paquet MSIX, et Windows redirige les écritures dans `AppData` des programmes qu'il lance (dont le connecteur) vers une copie privée que la fenêtre ne voit pas. Au premier lancement, Revisio copie l'ancienne bibliothèque de la version 1.0.0 (`%APPDATA%\ch.revisio.desktop\revisio.db`) dans le nouveau dossier. L'ancien fichier reste en place.

Une copie est gardée chaque jour dans le sous-dossier `backups` (les 10 dernières). Réglages > Données permet d'exporter une sauvegarde complète.

## Format JSON (v2)

```json
{
  "format": 2,
  "type": "quiz",
  "title": "Marketing – Quiz du chapitre 3",
  "subject": "Marketing – Chapitre 3",
  "tags": ["examen"],
  "items": [
    {"kind": "single", "question": "Lequel n'est pas un des 4P ?", "options": ["Produit", "Prix", "Personnel", "Promotion"], "answer": 2, "explanation": "…"},
    {"kind": "multi", "question": "…", "options": ["…", "…", "…"], "answer": [0, 2]},
    {"kind": "truefalse", "question": "…", "answer": true}
  ]
}
```

Pour des flashcards : `"type": "flashcards"` et des entrées `{"front": "…", "back": "…"}`.

- `answer` est la position de la bonne option **en partant de 0**.
- `subject`, `tags`, `id`, `explanation` et `source` sont facultatifs. Revisio attribue les identifiants manquants.
- Un fichier peut contenir un tableau de decks.
- Les anciens formats (`deckName` + `cards`, `testName` + `questions` avec `correctIndex`) sont convertis à l'import.

L'onglet **Instructions** de l'appli donne le détail et une consigne prête à coller dans une IA.

## Claude

### Avec une clé API

1. Crée une clé sur [console.anthropic.com](https://console.anthropic.com/settings/keys).
2. Réglages > Claude > Ajouter une clé. La clé est rangée dans le trousseau du système (Gestionnaire d'identification Windows, Trousseau macOS, Secret Service sous Linux).
3. Glisse un PDF (ou un `.txt` / `.md`) dans la fenêtre, choisis les options et lance la génération.

L'usage de l'API est facturé séparément d'un abonnement Claude.ai. Pour un cours de 30 pages, compte environ 0,50 $ avec Claude Opus 5.5 (modèle par défaut). Sonnet 5.5 et Haiku 5.5 coûtent moins cher (Réglages > Modèle). Taille maximale d'un PDF : environ 23 Mo.

### Avec Claude Desktop

1. Réglages > Claude Desktop > **Connecter**. Revisio ajoute l'entrée `revisio` dans `claude_desktop_config.json`, après en avoir fait une copie de sauvegarde.
2. Quitte puis relance Claude Desktop.
3. Dans Claude, glisse ton PDF et écris par exemple : *« Crée les flashcards et un quiz de ce cours dans Revisio, collection Semestre 3 / Marketing »*.

Le connecteur est l'exécutable de Revisio lancé avec `--mcp`, qui parle le protocole MCP sur stdio. Ses outils : `list_library`, `get_deck`, `create_deck`, `add_items`, `update_items`, `delete_items` et `format_guide`. Il écrit dans la même base que la fenêtre, qui se met à jour toute seule.

Configuration manuelle (Réglages > « Copier la configuration manuelle ») :

```json
{
  "mcpServers": {
    "revisio": { "command": "C:\\Program Files\\Revisio\\revisio.exe", "args": ["--mcp"] }
  }
}
```

## Raccourcis

| Touche | Action |
| --- | --- |
| `Ctrl+O` | Importer des fichiers JSON |
| `Ctrl+N` | Nouveau deck |
| `Ctrl+F` ou `/` | Rechercher |
| `Ctrl+Entrée` | Enregistrer dans l'éditeur et les fenêtres |
| `Espace` | Afficher la réponse, puis « Je savais » |
| `1` / `2` | « À revoir » / « Je savais » |
| `U` | Annuler la dernière note |
| `1`…`9`, `V`/`F` | Répondre au quiz |
| `Entrée` | Valider, puis question suivante |
| `E` / `S` | Modifier / mettre en favori |
| `Échap` | Quitter, mettre en pause, fermer |

## Développement

Prérequis : [Rust](https://rustup.rs), [Node.js](https://nodejs.org) 18+, et les dépendances système de Tauri ([guide](https://tauri.app/start/prerequisites/)). Sous Windows, ce sont les *Build Tools C++* de Visual Studio et WebView2 (déjà présent sur Windows 10/11).

```bash
npm install          # installe le CLI Tauri
npm run dev          # lance l'appli en mode développement
npm run build        # compile l'appli et les installeurs (src-tauri/target/release/bundle)
cd src-tauri && cargo test   # tests Rust
```

Tester l'interface dans un navigateur, sans Rust, avec une fausse base en mémoire :

```bash
python -m http.server 8765
# puis ouvrir http://localhost:8765/dev/mock.html
```

### Compiler pour macOS et Linux

Une application Tauri se compile sur le système visé. Le workflow `.github/workflows/build.yml` produit les installeurs Windows, macOS (universel) et Linux. Pour le lancer : *Actions > Build > Run workflow*, ou pousse un tag `v1.0.0`, ce qui crée une release brouillon avec les installeurs.

Les installeurs ne sont pas signés. Windows SmartScreen et macOS Gatekeeper afficheront un avertissement au premier lancement (macOS : clic droit > Ouvrir).

### Structure

```
ui/                 Interface (HTML, CSS, JavaScript sans framework ni étape de build)
  base.css          Design repris du site de révision d'origine
  app.css           Styles propres à l'appli de bureau
  util.js           Markdown léger, logique de quiz, icônes
  i18n.js           Textes FR / EN et exemples JSON
  app.js            Vues, actions, sessions de révision et de quiz
src-tauri/src/
  deck.rs           Conversion des formats JSON vers v2, validation, export (une entrée par ligne)
  db.rs             Base SQLite : collections, decks, cartes, progression, sauvegardes
  claude.rs         Génération de decks avec l'API Claude (PDF, sortie JSON structurée, streaming)
  apikey.rs         Stockage de la clé API dans le trousseau du système
  mcp.rs            Connecteur MCP pour Claude Desktop (`revisio --mcp`)
  desktop.rs        Inscription du connecteur dans la configuration de Claude Desktop
  lib.rs            Commandes Tauri appelées par l'interface
dev/                Page de test de l'interface avec un faux backend
```
