//! The real WebSocket under the Gateway and the Discord relay client, over
//! tokio-tungstenite and rustls. Built only with the `discord-gateway`
//! feature; without it, [`super::open_socket`] answers
//! [`OpenError::Unsupported`].

use std::sync::Arc;

use crumb_auth::SecretString;
use futures_util::{SinkExt, StreamExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::http::header::AUTHORIZATION;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::protocol::frame::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
use tokio_tungstenite::{Connector, MaybeTlsStream, WebSocketStream};
use zeroize::Zeroizing;

use super::{CLOSE_TIMEOUT, CONNECT_TIMEOUT, Incoming, OpenError, Transport};

/// A real Gateway or relay socket.
pub(crate) struct WebSocket(WebSocketStream<MaybeTlsStream<TcpStream>>);

impl Transport for WebSocket {
    async fn send(&mut self, text: &str) -> bool {
        self.0.send(Message::text(text)).await.is_ok()
    }

    async fn next(&mut self) -> Incoming {
        loop {
            match self.0.next().await {
                Some(Ok(Message::Text(text))) => return Incoming::Text(text.as_str().to_owned()),
                Some(Ok(Message::Close(frame))) => {
                    return Incoming::Closed(frame.map(|frame| u16::from(frame.code)));
                }
                // Pings are answered by tungstenite; binary frames are not
                // used with JSON encoding.
                Some(Ok(_)) => {}
                Some(Err(_)) | None => return Incoming::Closed(None),
            }
        }
    }

    async fn close(&mut self, code: u16) {
        let frame = CloseFrame {
            code: CloseCode::from(code),
            reason: "".into(),
        };
        let _ = tokio::time::timeout(CLOSE_TIMEOUT, self.0.close(Some(frame))).await;
    }
}

/// TLS for the Gateway: rustls on the aws-lc-rs provider reqwest already
/// uses, trusting the system's root certificates.
fn tls_config() -> Result<rustls::ClientConfig, String> {
    let mut roots = rustls::RootCertStore::empty();
    let _ = roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
    if roots.is_empty() {
        return Err("no trusted root certificates were found on this system".to_owned());
    }
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    Ok(rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|error| error.to_string())?
        .with_root_certificates(roots)
        .with_no_client_auth())
}

/// Opens a WebSocket to `url` over the Gateway's rustls setup, accepting
/// messages of at most `max_bytes`. With `bearer`, the upgrade carries it
/// as a sensitive `Authorization` header, as the Discord relay needs.
pub(crate) async fn open_socket(
    url: &str,
    bearer: Option<&SecretString>,
    max_bytes: usize,
) -> Result<WebSocket, OpenError> {
    let mut request = url
        .into_client_request()
        .map_err(|_| OpenError::Other("the WebSocket URL cannot be used".to_owned()))?;
    if let Some(token) = bearer {
        let header = Zeroizing::new(format!("Bearer {}", token.expose()));
        let mut value = HeaderValue::from_str(&header)
            .map_err(|_| OpenError::Other("the crumb.elixpo sign-in is malformed".to_owned()))?;
        value.set_sensitive(true);
        request.headers_mut().insert(AUTHORIZATION, value);
    }
    let config = WebSocketConfig::default()
        .max_message_size(Some(max_bytes))
        .max_frame_size(Some(max_bytes));
    let connector = Connector::Rustls(Arc::new(tls_config().map_err(OpenError::Other)?));
    let handshake = tokio_tungstenite::connect_async_tls_with_config(
        request,
        Some(config),
        true,
        Some(connector),
    );
    match tokio::time::timeout(CONNECT_TIMEOUT, handshake).await {
        Ok(Ok((socket, _response))) => Ok(WebSocket(socket)),
        Ok(Err(tokio_tungstenite::tungstenite::Error::Http(response))) => {
            Err(OpenError::Status(response.status().as_u16()))
        }
        // Errors name the URL at most, never a header.
        Ok(Err(error)) => Err(OpenError::Other(error.to_string())),
        Err(_) => Err(OpenError::Other("timed out connecting".to_owned())),
    }
}
