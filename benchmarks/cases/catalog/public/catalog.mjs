export async function catalog(fetchPage) {
	return (await fetchPage()).items;
}
