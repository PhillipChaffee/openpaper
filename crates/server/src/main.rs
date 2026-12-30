//! Loopback service entry point.
use openpaper_server::{http::serve_with_reader, initialize, web_reader::ReaderAssets};
use rusqlite::Connection;
use std::{env, error::Error, net::Ipv4Addr, path::Path};
use tokio::net::TcpListener;
#[tokio::main(worker_threads = 2)]
async fn main() -> Result<(), Box<dyn Error + Send + Sync>> {
    let db = Connection::open(env::var("OPENPAPER_DATABASE")?)?;
    initialize(&db)?;
    if let Some(seconds) = env::var_os("OPENPAPER_DEVICE_LEASE_SECONDS") {
        let seconds = seconds
            .to_str()
            .ok_or("invalid OPENPAPER_DEVICE_LEASE_SECONDS")?;
        openpaper_server::lease::configure(&db, seconds.parse()?)?;
    }
    let port = env::var("OPENPAPER_PORT")
        .unwrap_or_else(|_| "8742".into())
        .parse::<u16>()?;
    let redirect = env::var("OPENPAPER_REDIRECT_URI").unwrap_or_default();
    let single = match env::var("OPENPAPER_MODE").as_deref() {
        Ok("multi") => false,
        Ok("single") | Err(env::VarError::NotPresent) => true,
        _ => return Err("invalid OPENPAPER_MODE".into()),
    };
    let reader = env::var_os("OPENPAPER_WEB_ROOT")
        .map(|root| ReaderAssets::load(Path::new(&root)))
        .transpose()?;
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await?;
    serve_with_reader(
        db,
        listener,
        single,
        redirect.into(),
        reader,
        std::future::pending(),
    )
    .await?;
    Ok(())
}
