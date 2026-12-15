# Changelog

What changed in each release. The dashboard shows the new entries once after an update, so write them for the people using it.

Format: one `## X.Y.Z - YYYY-MM-DD` heading per release, newest first, with one `- ` line per change. `**bold**` and `` `code` `` are supported. Entries under `## Unreleased` are not shown until they get a version.

## Unreleased

## 0.6.1 - 2026-12-15

- Security: the Docker image no longer includes npm, npx, corepack or yarn, which the dashboard never used. This removes the critical `cross-spawn` vulnerability (CVE-2026-137199) that image scanners reported.

## 0.6.0 - 2026-12-10

- **Scheduled maintenance.** On the System page, have the Deco reboot the network every day or once a week at a set time, and install new firmware on its own in a night-time window. Both run on the Deco itself, even when the dashboard is off.
- **VPN.** A new page to run a VPN server on the Deco (WireGuard, OpenVPN, PPTP or L2TP/IPSec): manage accounts and devices, show a WireGuard device's QR code to import it straight into the WireGuard app, download the `.conf` or `.ovpn` file, and see and disconnect who is connected. As a VPN client, the Deco can send all devices, or only the ones you choose, out through a VPN you add, with an option to cut their internet if the VPN drops.
- **Mesh management.** Change a Deco's room or remove it from the network from the Devices page, and let new Decos plugged in by cable join on their own. For a device on Wi-Fi, pick the Deco it should stay connected to, or stop it from moving between Decos.
- **Alerts and weekly report.** On the System page, get a message by ntfy, Telegram or webhook when a new device joins the network, a Deco goes offline or the internet comes back after an outage (outages under 3 minutes stay quiet), plus a weekly summary. The server keeps watching with the dashboard closed; set `DECO_PASSWORD` so it also does after a restart.
- Settings read over the Deco app's channel no longer fail when the Deco has a lot to send back (for example a long list of devices).

## 0.5.0 - 2026-12-09

- **Parental controls.** A new page for the Deco's profiles: group someone's devices, pause their internet, set a daily time limit for weekdays and weekends, a bedtime and blocked websites.
- The notice about a new version now shows up within minutes of the release, instead of up to six hours later.

## 0.4.0 - 2026-12-09

- **Speed test.** Run the Deco's own speed test from the Internet page: download, upload, ping and jitter, with a chart of past results.
- **QoS.** Choose which kind of traffic comes first (gaming, streaming, video calls…), set your Internet plan's speed, and give a device priority for 1, 2 or 4 hours or always.

## 0.3.0 - 2026-12-09

- **Update notices.** The dashboard tells you when a newer version is out, with a link to what changed.
- **What's new.** After an update, a window like this one lists what changed. Click the version at the bottom of the sidebar to see it again.
- The sidebar no longer shows the router model under the title.

## 0.2.0 - 2026-12-07

- **Port forwarding.** Add, edit and remove port forwarding rules (needs the e-mail of the TP-Link account that owns the Deco).
- **Network settings.** Internet connection (WAN), LAN, DHCP, DNS, IPv6, DMZ, VLAN and dynamic DNS, saved without a page refresh.
- **Wi-Fi.** Schedule, LED control, Fast Roaming, beamforming, channels, security mode and guest network options.
- **Wi-Fi QR codes** so phones can join by scanning.
- Published as a ready-made Docker image on GitHub Container Registry (amd64 and arm64).
- A live demo with sample data that runs entirely in the browser.
