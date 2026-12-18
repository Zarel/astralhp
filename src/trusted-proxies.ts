import { BlockList, isIP } from "node:net";

// https://www.cloudflare.com/ips-v4/ and https://www.cloudflare.com/ips-v6/
const cloudflare = [
	"173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18",
	"108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17",
	"162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
	"2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32",
	"2a06:98c0::/29", "2c0f:f248::/32",
];

export class TrustedProxies {
	private readonly ranges = new BlockList();

	constructor(entries: readonly string[]) {
		for (const entry of entries) {
			if (entry === "cloudflare") {
				for (const range of cloudflare) this.add(range);
			} else {
				this.add(entry);
			}
		}
	}

	private add(entry: string): void {
		const match = typeof entry === "string" ? /^([^/%]+)(?:\/(0|[1-9]\d{0,2}))?$/.exec(entry) : null;
		const ip = match?.[1] ?? "";
		const family = isIP(ip);
		const bits = family === 6 ? 128 : 32;
		const length = Number(match?.[2] ?? bits);
		if (!family || length > bits) {
			throw new Error(`Invalid trustedProxies entry: ${entry}`);
		}
		this.ranges.addSubnet(ip, length, family === 6 ? "ipv6" : "ipv4");
	}

	clientAddress(forwardedFor: string): string | undefined {
		// Apache supplies the rightmost address. Only a trusted hop can vouch for the next one.
		let address: string | undefined;
		for (const hop of forwardedFor.split(",").reverse()) {
			const ip = hop.trim();
			const family = isIP(ip);
			if (!family || ip.includes("%")) break;
			address = ip;
			if (!this.ranges.check(ip, family === 6 ? "ipv6" : "ipv4")) break;
		}
		return address;
	}
}
