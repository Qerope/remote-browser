# remote-browser

A small self-hosted remote browser. Headless Chromium runs on your server, and you drive it from any browser tab: live view, mouse, keyboard, paste, tabs, address bar. Persistent profile, so logins survive restarts.

About 300 lines, two dependencies (`playwright-core`, `ws`). No container.

## Security model

- **Unix socket only.** The app never opens a TCP port. Put nginx in front for a domain (below), or use an SSH tunnel and nothing is public.
- **Password + TOTP 2FA** (constant-time compares, each code usable once, 5 failures/minute per IP, random 7-day session cookie, `HttpOnly` + `SameSite=Strict` + `Secure` behind HTTPS). WebSocket checks the cookie and the `Origin`.
- **Locked-down service.** Dedicated unprivileged user, Chromium's own sandbox enabled, systemd sandboxing (`ProtectSystem=strict`, `NoNewPrivileges`, no capabilities, memory/task limits).
- **No pivot into your server.** The service cannot open connections to loopback, private ranges, link-local/cloud metadata, or the host's own public IPs, so a page cannot talk to your other local services. Enforced by systemd, not by the app.
- Only `http(s)` URLs can be typed. Downloads are off.

A browser is a large attack surface. Keep Chromium updated (`install.sh` re-run does it), and don't log in to anything you cannot afford to lose on a host you don't trust.

## Install (Ubuntu 22.04+, root)

```sh
git clone https://github.com/Qerope/remote-browser && cd remote-browser
sudo ./deploy/install.sh          # creates user, installs Chromium + deps, starts the service (always restarts)
sudo cat /etc/remote-browser.env  # generated password + RB_TOTP_SECRET (add it to an authenticator app)
```

Options (environment variables for the installer):

- `DOMAIN=rb.example.com`: nginx vhost + Let's Encrypt certificate. DNS must already point at the host. Re-running is safe.
- `VNC=10.147.20.2:5900`: adds a **Mac** button that opens a noVNC viewer to that host (for example a Mac over ZeroTier). Several Macs: `VNC='Studio=10.147.20.2:5900,Laptop=10.147.20.98:5900'` (the viewer gets a picker). The service is allowed to reach only those IPs inside the private ranges. macOS Screen Sharing asks for your Mac username and password.

- `APPS='Desktop=https://10.147.20.5:8443'`: serves web apps on private addresses (for example over ZeroTier) at `/apps/<name>/`, behind this login, with a toolbar link each. Comma-separated `Name=URL`; the URL may include a path (`Desktop=https://10.147.20.5:8443/sub`). HTTP and WebSockets are passed through; the app must use relative URLs and keeps its own login. An https app's certificate is not checked, so only use it over a private network.

Without a domain, connect through a tunnel:

```sh
ssh -L 8080:/run/remote-browser/sock you@your-server
# open http://localhost:8080
```

Log out and back in once after install so your user picks up the `rbrowser` group.

## Develop

```sh
npm install
RB_PASSWORD=some-long-password RB_LISTEN=8080 RB_PROFILE=./profile npx playwright-core install chromium && \
RB_PASSWORD=some-long-password RB_LISTEN=8080 npm start
npm test
```

## Fewer captchas: exit through your own IP

Datacenter IPs trigger captchas and logouts. `tools/mac-exit` is a small SOCKS5 proxy for a home machine on the same ZeroTier network (macOS LaunchAgent, `tools/mac-exit/install.sh <its-zt-ip> <server-zt-ip>`). It only accepts the server and refuses private, loopback and LAN destinations. Then install with `PROXY=<its-zt-ip>:1080`. With more than one home machine, list them: `PROXY=10.147.20.98:1080,10.147.20.2:1080`; Chromium uses the first that answers (they share your home IP, so failing over doesn't change it). There is no direct fallback, so your IP never changes mid-session; if the home machine is asleep the browser has no internet. To turn it off, delete the `RB_PROXY` line from `/etc/remote-browser.env` and restart the service.

## Userscripts

Open **Scripts** in the toolbar. Tampermonkey-style: `@match`/`@include`, `@run-at`, `GM_addStyle`, `GM_getValue`, `GM_setValue`; top frame only; applied on the next page load.

## Limits

One viewer at a time (a new window replaces the old one). No touch input, no copy-out of the remote clipboard, no audio. On macOS, Cmd is sent as Ctrl. Headless Chromium, so some sites that detect headless may object.
