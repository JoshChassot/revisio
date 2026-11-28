// No console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // `revisio --mcp` runs the Claude connector (stdio) instead of opening the window.
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "--mcp") {
        // Optional `--db <path>`: Claude Desktop passes the library path explicitly.
        let mut db = args
            .iter()
            .position(|a| a == "--db")
            .and_then(|i| args.get(i + 1))
            .map(std::path::PathBuf::from)
            .unwrap_or_else(revisio_lib::db::db_path);
        // A path inside AppData comes from a Revisio 1.0.0 configuration: under Claude Desktop from
        // the Microsoft Store, Windows would redirect it to a private copy. Use the shared library.
        if revisio_lib::db::in_app_data(&db) {
            db = revisio_lib::db::db_path();
        }
        // The window creates the library (and copies the old one) on first launch. Creating it here
        // would start an empty library that hides the user's decks.
        if !db.exists() {
            eprintln!("revisio: no library at {}. Open the Revisio window once, then restart Claude.", db.display());
            std::process::exit(1);
        }
        std::process::exit(revisio_lib::mcp::run(&db));
    }
    revisio_lib::run();
}
