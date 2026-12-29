#![allow(
    clippy::unwrap_used,
    reason = "test helpers sit outside #[test], where clippy's in-test allowance does not reach"
)]

use apert::axum::Auth;
use apert::{Apert, Store};
use ashtwin_core::db::{self, Db};
use ashtwin_server::{AppState, router};
use axum::Router;

use crate::common::test_media;
pub use crate::passkey::ORIGIN;
use crate::passkey::{Authenticator, cookie, enroll};

/// The app with passkey sign-in on, over empty temp databases.
pub struct Site {
    pub app: Router,
    pub apert: Apert,
    #[allow(
        dead_code,
        reason = "each test crate compiles this module; not all of them seed rows"
    )]
    pub db: Db,
    _notes: tempfile::TempDir,
    _auth: tempfile::TempDir,
}

impl Site {
    #[allow(
        dead_code,
        reason = "each test crate compiles this module; not all of them sign in"
    )]
    pub async fn user(&self, handle: &str) -> (apert::User, String) {
        let (_, invite) = self.apert.admin().add_user(handle, handle).await.unwrap();
        let count = self.apert.users().list().await.unwrap().len();
        let mut passkey = Authenticator::new(u8::try_from(count).unwrap());
        let (session, user) = enroll(&self.apert, &mut passkey, &invite).await;
        (user, cookie(&session))
    }
}

pub async fn site() -> Site {
    let (db, notes) = Db::connect_temp().await;
    db::migrate(&db.writer).await.unwrap();
    let auth = tempfile::tempdir().unwrap();
    let store = Store::open(auth.path().join("auth.db")).await.unwrap();
    let mut config = apert::Config::for_origin(ORIGIN).unwrap();
    config.oauth = Some(ashtwin_server::mcp::oauth());
    let apert = Apert::new(store, config).await.unwrap();
    let mut state = AppState::new(db.clone(), test_media());
    state.auth = Some(Auth::new(apert.clone()));
    Site {
        app: router(state),
        apert,
        db,
        _notes: notes,
        _auth: auth,
    }
}
