use std::net::UdpSocket;

/// Returns the host machine's primary LAN IPv4 address for future LocalSend-mode
/// offline peer discovery (zero external crates required).
#[tauri::command]
fn get_local_ip_addresses() -> Vec<String> {
    let mut ips = Vec::new();
    if let Ok(socket) = UdpSocket::bind("0.0.0.0:0") {
        if socket.connect("8.8.8.8:80").is_ok() {
            if let Ok(local_addr) = socket.local_addr() {
                let ip = local_addr.ip();
                if !ip.is_loopback() {
                    ips.push(ip.to_string());
                }
            }
        }
    }
    ips
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![get_local_ip_addresses])
        .run(tauri::generate_context!())
        .expect("error while running SyncPadIO native app");
}
