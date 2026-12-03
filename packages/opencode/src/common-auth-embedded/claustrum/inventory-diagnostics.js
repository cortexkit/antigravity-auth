export function inventoryDecodeFailures(inventory) {
    const rows = inventory.undecodableRows;
    if (!rows?.length)
        return undefined;
    const credentialIds = [];
    for (const diagnostic of rows) {
        // Claustrum reports `<id>: <code>` or `row <index>: <code>`. Split at
        // the last delimiter because credential ids can include colons. A
        // row-shaped id is indistinguishable from an index, so don't assume it.
        const delimiter = diagnostic.lastIndexOf(': ');
        if (delimiter === -1 || delimiter + 2 === diagnostic.length)
            return { count: rows.length };
        const id = diagnostic.slice(0, delimiter);
        if (!id.trim() || /^row \d+$/.test(id.trim()))
            return { count: rows.length };
        credentialIds.push(id);
    }
    return { count: rows.length, credentialIds };
}
