import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';

export type Category = { id: string; owner_id: string; name: string; entry_count: number };
export function categoryKey(name: string): string {
  return name.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('ru');
}
export function cleanCategoryName(name: string): string {
  return name.normalize('NFKC').trim().replace(/\s+/gu, ' ');
}
export function validCategoryName(name: string): boolean {
  const value = cleanCategoryName(name);
  return value.length > 0 && value.length <= 100 && categoryKey(value) !== 'inbox';
}
export function listCategories(db: Database, owner: string): Category[] {
  return db.prepare(`SELECT c.id, c.owner_id, c.name, COUNT(e.id) AS entry_count
    FROM categories c LEFT JOIN entries e ON e.category_id = c.id AND e.owner_id = c.owner_id
    WHERE c.owner_id = ? GROUP BY c.id ORDER BY c.name COLLATE NOCASE`)
    .all(owner) as Category[];
}
export function findCategory(db: Database, owner: string, name: string) {
  return db.prepare('SELECT id, owner_id, name FROM categories WHERE owner_id = ? AND normalized_name = ?')
    .get(owner, categoryKey(name)) as { id: string; owner_id: string; name: string } | undefined;
}
export function categoryById(db: Database, owner: string, id: string) {
  return db.prepare('SELECT id, owner_id, name FROM categories WHERE id = ? AND owner_id = ?')
    .get(id, owner) as { id: string; owner_id: string; name: string } | undefined;
}
// Call only inside a transaction when combined with creating/updating an entry.
export function ensureCategory(db: Database, owner: string, requested: string) {
  if (!validCategoryName(requested)) throw new Error('Некорректное название категории');
  const name = cleanCategoryName(requested);
  db.prepare(`INSERT INTO categories (id, owner_id, name, normalized_name, created_at, data_policy)
    VALUES (?, ?, ?, ?, ?, ai_policy(?)) ON CONFLICT(owner_id, normalized_name) DO NOTHING`)
    .run(randomUUID(), owner, name, categoryKey(name), new Date().toISOString(), owner);
  return findCategory(db, owner, name)!;
}
export function renameCategory(db: Database, owner: string, id: string, requested: string) {
  if (!validCategoryName(requested)) return 'invalid' as const;
  const existing = categoryById(db, owner, id);
  if (!existing) return 'not_found' as const;
  const other = findCategory(db, owner, requested);
  if (other && other.id !== id) return 'duplicate' as const;
  const name = cleanCategoryName(requested);
  db.prepare('UPDATE categories SET name = ?, normalized_name = ? WHERE id = ? AND owner_id = ?')
    .run(name, categoryKey(name), id, owner);
  // Legacy project column is retained as a mirror for old clients and export.
  db.prepare('UPDATE entries SET project = ?, updated_at = ? WHERE category_id = ? AND owner_id = ?')
    .run(name, new Date().toISOString(), id, owner);
  return 'ok' as const;
}
export function deleteCategory(db: Database, owner: string, id: string) {
  const existing = categoryById(db, owner, id);
  if (!existing) return false;
  // Do not delete entries: they become uncategorized.
  db.prepare(`UPDATE entries SET category_id = NULL, project = 'Inbox',
    manual_fields = json_patch(manual_fields, '{"project":true,"category_id":true}'), updated_at = ?
    WHERE category_id = ? AND owner_id = ?`).run(new Date().toISOString(), id, owner);
  db.prepare('DELETE FROM categories WHERE owner_id = ? AND id = ?').run(owner, id);
  return true;
}
