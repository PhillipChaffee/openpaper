//! Loopback service entry point.
use openpaper_server::{http::serve, initialize};
use rusqlite::Connection;
use std::{env, error::Error, net::Ipv4Addr};
use tiny_http::Server;
fn main() -> Result<(), Box<dyn Error + Send + Sync>> {
    let mut db = Connection::open(env::var("OPENPAPER_DATABASE")?)?;
    initialize(&db)?;
    let port = env::var("OPENPAPER_PORT")
        .unwrap_or_else(|_| "8742".into())
        .parse::<u16>()?;
    let redirect = env::var("OPENPAPER_REDIRECT_URI").unwrap_or_default();
    let single = match env::var("OPENPAPER_MODE").as_deref() {
        Ok("multi") => false,
        Ok("single") | Err(env::VarError::NotPresent) => true,
        _ => return Err("invalid OPENPAPER_MODE".into()),
    };
    let server = Server::http((Ipv4Addr::LOCALHOST, port))?;
    serve(&mut db, server.incoming_requests(), single, &redirect)
}
