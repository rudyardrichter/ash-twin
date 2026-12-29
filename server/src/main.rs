use std::net::SocketAddr;
use std::sync::Arc;

use anyhow::Context;
use apert::Apert;
use apert::cli::{ClientCmd, UserCmd};
use ashtwin_core::db;
use ashtwin_core::docs::Docs;
use ashtwin_core::keys::{self, Keys};
use ashtwin_server::config::{ClientIp, Config, MarkdownRewrite, MediaStore};
use ashtwin_server::secrets::Secrets;
use ashtwin_server::{AppState, router};
use clap::Parser;
use object_store::ObjectStore;
use tracing_subscriber::EnvFilter;

/// Not `reconcile()`, which bumps `updated_at` and would reorder every list. Never fatal, since
/// `links` is derived and rebuildable. Runs after the bind; nothing served reads `links` before
/// it's current.
async fn index_links(db: &db::Db) {
    tracing::info!("links index pass started");
    let started = std::time::Instant::now();
    let pass = ashtwin_core::docs::backfill_links(db).await;
    let elapsed = started.elapsed();
    match pass {
        Ok(pass) if pass.skipped > 0 && pass.rebuilt => tracing::warn!(
            scanned = pass.scanned,
            filled = pass.filled,
            cleared = pass.cleared,
            skipped = pass.skipped,
            ?elapsed,
            "links rebuild skipped notes: the grammar stamp is withheld and it reruns next boot"
        ),
        Ok(pass) if pass.skipped > 0 => tracing::warn!(
            scanned = pass.scanned,
            filled = pass.filled,
            skipped = pass.skipped,
            ?elapsed,
            "links backfill skipped notes: they are retried next boot"
        ),
        Ok(pass) if pass.rebuilt => tracing::info!(
            scanned = pass.scanned,
            filled = pass.filled,
            cleared = pass.cleared,
            ?elapsed,
            "rebuilt links under the current grammar"
        ),
        Ok(pass) => tracing::info!(
            scanned = pass.scanned,
            filled = pass.filled,
            ?elapsed,
            "links index pass done"
        ),
        Err(error) => tracing::error!(%error, ?elapsed, "links index pass failed"),
    }
}

async fn measure_rewrite(db: &db::Db) {
    let started = std::time::Instant::now();
    match ashtwin_core::rewrite::dry_run(db).await {
        Ok(run) => {
            for (cause, count) in &run.causes {
                tracing::info!(
                    cause = *cause as u8,
                    notes = count.notes,
                    owners = count.owners,
                    instances = count.instances,
                    "markdown rewrite dry run: a cause"
                );
            }
            tracing::info!(
                scanned = run.scanned,
                elapsed = ?started.elapsed(),
                "markdown rewrite dry run done; nothing was written"
            );
        }
        Err(error) => tracing::error!(%error, "markdown rewrite dry run failed"),
    }
}

/// Fatal, because a note the pass skipped becomes a draft at its next edit and the pass never
/// revisits a draft; serving before it finishes would lose that note's links.
async fn title_drafts(docs: &Docs) -> anyhow::Result<()> {
    let started = std::time::Instant::now();
    let pass = docs.title_drafts().await.context("typing derived titles")?;
    anyhow::ensure!(
        pass.skipped == 0,
        "the title pass skipped {} notes; see the errors above",
        pass.skipped
    );
    if pass.ran {
        tracing::info!(
            titled = pass.titled,
            drafted = pass.drafted,
            elapsed = ?started.elapsed(),
            "typed the derived titles of existing notes"
        );
    }
    Ok(())
}

/// Before the bind, so that no request reads a link with unset owners.
async fn repair_link_owners(db: &db::Db) -> anyhow::Result<()> {
    let repaired = ashtwin_core::docs::repair_link_owners(db)
        .await
        .context("repairing link owners")?;
    if repaired > 0 {
        tracing::info!(repaired, "set the owners of links an older release wrote");
    }
    Ok(())
}

/// Before the bind, so that no request reads a `meta.taken` that names a private note to someone
/// who doesn't own that note.
async fn settle_markers(docs: &Docs) -> anyhow::Result<()> {
    let recorded = docs.record_markers().await;
    if let Some(recorded) = recorded.context("recording the notes that title markers name")? {
        tracing::info!(recorded, "recorded the note that each title marker names");
    }
    let swept = docs.sweep_markers().await;
    let swept = swept.context("re-arbitrating the notes whose marker names a private note")?;
    if swept > 0 {
        tracing::info!(
            swept,
            "re-arbitrated notes whose marker named a private note"
        );
    }
    Ok(())
}

async fn sweep(docs: Arc<Docs>) {
    let mut tick = tokio::time::interval(std::time::Duration::from_secs(5 * 60));
    loop {
        tick.tick().await;
        sweep_once(&docs).await;
    }
}

/// Shouldn't call `deleted_text::sweep`, which takes the write lock for a time that grows with the
/// database.
async fn sweep_once(docs: &Docs) {
    docs.evict_idle(std::time::Duration::from_secs(30 * 60))
        .await;
    if let Err(error) = docs.sweep_markers().await {
        tracing::error!(%error, "the marker sweep failed");
    }
}

/// The rename worker must run after the links pass, never beside it; a drain that reads a
/// half-built `links` table misses referrers and still stamps the row done, with nothing left to
/// retry.
async fn background(
    db: db::Db,
    docs: Arc<Docs>,
    rewrites: bool,
    markdown: Option<MarkdownRewrite>,
) {
    index_links(&db).await;
    if markdown == Some(MarkdownRewrite::DryRun) {
        measure_rewrite(&db).await;
    }
    if !rewrites {
        tracing::warn!("rename worker disabled: renames will leave links unrewritten");
        return;
    }
    ashtwin_core::renames::run(&docs).await;
}

/// The ashtwin server. With no subcommand it serves.
#[derive(Parser)]
#[command(name = "ashtwin-server", version)]
struct Args {
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(clap::Subcommand)]
enum Command {
    /// Manage accounts in the `[auth]` database. Safe while the server runs.
    #[command(subcommand)]
    User(UserCmd),
    /// Manage the apps that people can connect to their account, such as Claude. Safe while the
    /// server runs.
    #[command(subcommand)]
    Client(ClientCmd),
    /// Count the logged updates and snapshots that hold a struct the app never writes, and the
    /// docs whose text holds an item the body lacks. Only reads, so it's safe while the server
    /// runs.
    AuditUpdates,
    /// Print the problems that people reported from the app, newest last. It only reads, so it's
    /// safe while the server runs.
    Reports {
        /// How many of the newest reports to print.
        #[arg(long, default_value_t = 20)]
        limit: u32,
    },
}

fn open_store(
    config: &Config,
    store: &MediaStore,
    name: &str,
) -> anyhow::Result<Arc<dyn ObjectStore>> {
    Ok(match store {
        MediaStore::Bucket(url) => {
            tracing::info!("{name} is {url}");
            Arc::new(
                object_store::gcp::GoogleCloudStorageBuilder::from_env()
                    .with_url(url)
                    .build()
                    .with_context(|| format!("opening the {name} bucket {url}"))?,
            )
        }
        MediaStore::Dir(dir) => {
            // A config with litestream is a production one, and a local directory there is outside
            // every backup and invisible to healthz.
            anyhow::ensure!(
                config.storage.litestream_metrics_addr.is_none(),
                "{name} is a local directory ({}) but litestream is configured: \
                 a production store must be a gs:// bucket",
                dir.display()
            );
            tracing::warn!("{name} is {} (dev only; not backed up)", dir.display());
            std::fs::create_dir_all(dir)
                .with_context(|| format!("creating the {name} dir {}", dir.display()))?;
            Arc::new(
                object_store::local::LocalFileSystem::new_with_prefix(dir)
                    .with_context(|| format!("opening the {name} dir {}", dir.display()))?,
            )
        }
    })
}

/// `user rm` is the one way that apert deletes an account. The person's log stays until the
/// operator removes it.
async fn run_user_command(config: &Config, apert: &Apert, cmd: UserCmd) -> anyhow::Result<()> {
    let removed = match &cmd {
        UserCmd::Rm { handle, yes: true } => apert.users().by_handle(handle).await?,
        _ => None,
    };
    cmd.run(apert, &mut std::io::stdout()).await?;
    let (Some(user), Some(store)) = (removed, &config.storage.key_store) else {
        return Ok(());
    };
    let user = user.id.to_string();
    let store = open_store(config, store, "key_store")?;
    let deleted = keys::forget(store.as_ref(), &user).await.with_context(|| {
        format!(
            "the account is deleted. anchors/{user}/ in the key store is not: delete the \
             objects under it by hand"
        )
    })?;
    tracing::info!(user, deleted, "deleted the anchors of a deleted account");
    Ok(())
}

async fn keep_keys(keys: Arc<Keys>) {
    let people = loop {
        match keys.start().await {
            Ok(people) => break people,
            Err(keys::Unavailable) => tokio::time::sleep(KEY_STORE_RETRY).await,
        }
    };
    let mut running = tokio::task::JoinSet::new();
    for user in people {
        if running.len() >= CATCH_UPS_AT_ONCE {
            running.join_next().await;
        }
        let keys = keys.clone();
        running.spawn(async move {
            // The log of a deleted account stays, and nobody is left to catch up.
            let has_account = matches!(keys.has_account(&user).await, Ok(true));
            if has_account && keys.catch_up(&user).await.is_err() {
                tracing::warn!(user, "a person's key log is not caught up after the start");
            }
        });
    }
    while running.join_next().await.is_some() {}
    loop {
        tokio::time::sleep(KEY_STORE_LOOK).await;
        keys.look().await;
    }
}

async fn key_store(
    config: &Config,
    db: &db::Db,
    apert: Option<&Apert>,
) -> anyhow::Result<Option<Arc<Keys>>> {
    let secrets = Secrets::read(config.storage.key_store.is_some())?;
    let (Some(store), Some(apert), Some(nonce)) = (&config.storage.key_store, apert, secrets.nonce)
    else {
        return Ok(None);
    };
    let store = open_store(config, store, "key_store")?;
    let keys = ashtwin_server::open_keys(db.clone(), store, &nonce, apert).await;
    tracing::info!("encryption is offered: the key store is open");
    Ok(Some(Arc::new(keys.context("opening the key store")?)))
}

fn sign_in(config: &Config, apert: Apert) -> apert::axum::Auth {
    let auth = apert::axum::Auth::new(apert);
    match config.server.client_ip {
        ClientIp::Peer => auth.client_ip(apert::axum::peer_ip),
        ClientIp::XForwardedFor => auth.client_ip(apert::axum::forwarded_for),
    }
}

/// A route only expires an old ask when a request comes. This sweep expires it without one, so the
/// feed sends its `ask` frame to a device that waits for an answer.
fn end_old_asks(state: &AppState) -> Option<tokio::task::JoinHandle<()>> {
    let (keys, asks) = (state.keys.clone()?, state.asks.clone());
    Some(tokio::spawn(async move {
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(10));
        loop {
            tick.tick().await;
            asks.sweep((keys.clock)());
        }
    }))
}

const KEY_STORE_RETRY: std::time::Duration = std::time::Duration::from_secs(5);
const CATCH_UPS_AT_ONCE: usize = 4;
const KEY_STORE_LOOK: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

async fn open_auth(config: &Config) -> anyhow::Result<Option<Apert>> {
    let Some(auth) = &config.auth else {
        return Ok(None);
    };
    let path = &config.storage.auth_db_path;
    let store = apert::Store::open(path)
        .await
        .with_context(|| format!("opening auth database at {}", path.display()))?;
    let apert = (Apert::new(store, auth.clone()).await).context("starting auth")?;
    Ok(Some(apert))
}

async fn open_accounts(config: &Config) -> anyhow::Result<Apert> {
    (open_auth(config).await?).context("the config has no [auth] table, so there are no accounts")
}

/// `connect` would create an empty database at a mistyped path.
async fn open_existing(config: &Config) -> anyhow::Result<db::Db> {
    let path = &config.storage.db_path;
    anyhow::ensure!(path.exists(), "no database at {}", path.display());
    Ok(db::connect(path).await?)
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args = Args::parse();
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .with_writer(std::io::stderr)
        .init();

    let config = Config::resolve()?;
    match args.command {
        Some(Command::User(cmd)) => {
            let apert = open_accounts(&config).await?;
            run_user_command(&config, &apert, cmd).await
        }
        Some(Command::Client(cmd)) => {
            let apert = open_accounts(&config).await?;
            cmd.run(&apert, &mut std::io::stdin(), &mut std::io::stdout())
                .await?;
            Ok(())
        }
        Some(Command::Reports { limit }) => {
            let db = open_existing(&config).await?;
            for report in ashtwin_core::reports::latest(&db, limit).await? {
                println!("{report}");
            }
            Ok(())
        }
        Some(Command::AuditUpdates) => {
            let db = open_existing(&config).await?;
            let audit = ashtwin_core::ingress::audit(&db).await?;
            println!("{audit:#?}");
            Ok(())
        }
        None => serve(config).await,
    }
}

async fn serve(config: Config) -> anyhow::Result<()> {
    tracing::info!(commit = ashtwin_server::COMMIT, "ashtwin-server starting");
    tracing::info!("using database at {}", config.storage.db_path.display());
    let db = db::connect(&config.storage.db_path)
        .await
        .with_context(|| format!("opening database at {}", config.storage.db_path.display()))?;
    db::migrate(&db.writer)
        .await
        .context("running migrations")?;

    let media = open_store(&config, &config.storage.media_store, "media_store")?;

    let apert = open_auth(&config).await?;
    let keys = key_store(&config, &db, apert.as_ref()).await?;

    let mut state = AppState::new(db.clone(), media);
    state.auth = apert.map(|apert| sign_in(&config, apert));
    let keeper = keys.clone().map(|keys| tokio::spawn(keep_keys(keys)));
    state.keys = keys;
    if let Some(auth) = &state.auth {
        let origin = &auth.apert().config().public_origin;
        tracing::info!(%origin, "passkey sign-in required on every note route");
    } else {
        tracing::warn!("no [auth]: every note is open to anyone who reaches the port");
    }
    state.media_max_bytes = config.storage.media_max_bytes;
    if state.media_max_bytes != ashtwin_core::blobs::DEFAULT_MAX_BLOB_BYTES {
        tracing::info!("media upload cap raised to {} bytes", state.media_max_bytes);
    }
    state.litestream_metrics_addr = config.storage.litestream_metrics_addr;
    if let Some(addr) = state.litestream_metrics_addr {
        tracing::info!("healthz watches litestream metrics at {addr}");
        let auth_db = config.auth.as_ref().map(|_| &config.storage.auth_db_path);
        state.replicated_dbs = std::iter::once(&config.storage.db_path)
            .chain(auth_db)
            .map(|path| path.display().to_string())
            .collect();
    }
    let docs = state.docs.clone();

    // Idempotent, so every boot runs it; it also seeds a create that crashed mid-seed.
    let seeded = docs
        .seed_missing()
        .await
        .context("seeding docs for pre-doc notes")?;
    if seeded > 0 {
        tracing::info!(seeded, "moved notes onto the doc engine");
    }

    // Before the bind, or an edit to a note it hasn't reached yet makes that note a draft, and
    // before reconciliation, whose re-derivation does the same.
    title_drafts(&docs).await?;

    repair_link_owners(&db).await?;

    // A note whose mirror write failed has a log ahead of `indexed_seq`; it's re-derived here,
    // before the server takes traffic.
    let reconciled = docs.reconcile().await.context("startup reconciliation")?;
    if reconciled > 0 {
        tracing::info!(reconciled, "re-derived stale note mirrors");
    }

    settle_markers(&docs).await?;

    let sweeper = tokio::spawn(sweep(docs.clone()));

    let asks = end_old_asks(&state);

    let app = match &config.server.web_dist {
        Some(web_dist) => {
            tracing::info!("serving web app from {}", web_dist.display());
            ashtwin_server::router_with_web(state, web_dist)
                .with_context(|| format!("serving web_dist {}", web_dist.display()))?
        }
        None => router(state),
    };

    let listener = tokio::net::TcpListener::bind(config.server.bind)
        .await
        .with_context(|| format!("binding {}", config.server.bind))?;
    tracing::info!("listening on {}", listener.local_addr()?);
    let startup = tokio::spawn(background(
        db.clone(),
        docs.clone(),
        !config.server.disable_rename_worker,
        config.server.markdown_rewrite,
    ));
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await?;

    sweeper.abort();
    keeper.iter().for_each(tokio::task::JoinHandle::abort);
    asks.iter().for_each(tokio::task::JoinHandle::abort);
    // Asked to stop, never killed; the rename worker stops before its next referrer.
    docs.shut_down();
    if tokio::time::timeout(SHUTDOWN_GRACE, startup).await.is_err() {
        tracing::warn!("background task did not stop within the grace period");
    }
    // After the serve loop drains, and before the pools close.
    docs.flush_all().await;
    db.writer.close().await;
    db.readers.close().await;
    tracing::info!("shut down cleanly");
    Ok(())
}

/// How long the background task gets to reach a safe point once asked to stop. A timeout here means
/// the links pass is running, which is safe to cut off; it only writes derived rows, in
/// transactions of its own.
const SHUTDOWN_GRACE: std::time::Duration = std::time::Duration::from_secs(5);

async fn shutdown_signal() {
    let ctrl_c = async {
        tokio::signal::ctrl_c()
            .await
            .expect("installing ctrl-c handler");
    };
    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("installing SIGTERM handler")
            .recv()
            .await;
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        () = ctrl_c => {}
        () = terminate => {}
    }
}

#[cfg(test)]
mod tests {
    use ashtwin_core::notes::{self, NewNote};

    use super::*;

    const ADA: &str = "ada";
    /// Shorter than any wait for the writer: SQLite's busy timeout (core's `db::BUSY_TIMEOUT`) or
    /// the writer pool's acquire timeout.
    const CUT_OFF: std::time::Duration = std::time::Duration::from_secs(2);

    #[tokio::test]
    async fn an_idle_sweep_with_a_mark_set_does_not_change_the_file_or_take_the_write_lock() {
        let (db, dir) = db::Db::connect_temp().await;
        db::migrate(&db.writer).await.unwrap();
        let docs = Docs::new(db.clone());
        let gone = NewNote {
            owner: ADA.to_owned(),
            title: "Gone".to_owned(),
            body: "some kelp".to_owned(),
            tags: Vec::new(),
        };
        let gone = docs.create_note(gone).await.unwrap().id;
        assert!(notes::delete(&db, ADA, &gone).await.unwrap());
        let mark: Option<String> =
            sqlx::query_scalar("SELECT value FROM index_state WHERE key = 'deleted_text'")
                .fetch_optional(&db.readers)
                .await
                .unwrap();
        assert!(mark.is_some(), "the delete didn't set a mark");
        let idle = db.followers() == 0 && docs.open_count().await == 0;
        assert!(idle, "a socket is connected or a doc is open");
        let files =
            || ["test.db", "test.db-wal"].map(|file| std::fs::read(dir.path().join(file)).unwrap());
        let before = files();

        let writing = db.writer.begin_with("BEGIN IMMEDIATE").await.unwrap();
        tokio::time::timeout(CUT_OFF, sweep_once(&docs))
            .await
            .expect("the sweep waited for the writer");
        writing.rollback().await.unwrap();

        sweep_once(&docs).await;
        assert!(
            files() == before,
            "the sweep changed the database file or the WAL file"
        );
    }
}
