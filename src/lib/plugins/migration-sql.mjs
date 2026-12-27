/** The unqualified name created by a permanent CREATE TABLE statement. */
export function createdTableName(statement) {
	const sql = statement.replace(/^(?:\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/))*/, "").trimStart();
	const match = /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"(\w+)"|`(\w+)`|(\w+))(?=\s|\()/i.exec(sql);
	return match ? match[1] ?? match[2] ?? match[3].toLowerCase() : null;
}
