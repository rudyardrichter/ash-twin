use anyhow::Context as _;
use clap::{Parser, Subcommand};
use reqwest::header::{HeaderName, HeaderValue};

mod seed;

/// Debug client for the ashtwin server.
#[derive(Parser)]
#[command(name = "ashtwin-debug", version)]
struct Cli {
    /// Base URL of the ashtwin server
    #[arg(long, env = "ASHTWIN_SERVER", default_value = "http://127.0.0.1:7777")]
    server: String,

    /// Header to send, as `Name: value`; repeat it for more. A server with `[auth]` requires
    /// `Cookie` and `Origin`
    #[arg(long, value_parser = header)]
    header: Vec<(HeaderName, HeaderValue)>,

    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Check server health
    Health,
    /// Load the demo note corpus (skips titles that already exist)
    Seed,
}

fn header(text: &str) -> anyhow::Result<(HeaderName, HeaderValue)> {
    let (name, value) = text.split_once(':').context("expected `Name: value`")?;
    Ok((name.trim().parse()?, value.trim().parse()?))
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();
    let server = cli.server.trim_end_matches('/');
    let client = reqwest::Client::builder()
        .default_headers(cli.header.into_iter().collect())
        .build()?;
    match cli.command {
        Command::Health => {
            let url = format!("{server}/healthz");
            let response = client.get(&url).send().await?.error_for_status()?;
            println!("{}", response.text().await?);
        }
        Command::Seed => seed::run(&client, server).await?,
    }
    Ok(())
}
