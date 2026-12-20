export function key(value) {
	return `key:${value.trim().toLowerCase().replace(/\s+/g, "-")}`;
}
