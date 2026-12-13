const PROJECT_FIELDS = Object.freeze(['id', 'name', 'description', 'color', 'createdAt']);

function normalizeProject(record) {
  const source = record || {};
  const normalized = {
    id: String(source.id || ''),
    name: String(source.name || '').trim(),
    description: String(source.description || ''),
    color: String(source.color || '#5967d8'),
    createdAt: source.createdAt || new Date().toISOString(),
  };
  return Object.fromEntries(PROJECT_FIELDS.map((field) => [field, normalized[field]]));
}

module.exports = { PROJECT_FIELDS, normalizeProject };
