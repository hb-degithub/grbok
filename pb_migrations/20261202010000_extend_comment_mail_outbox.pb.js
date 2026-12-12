// Enlarge both select fields so a restored database accepts every worker template.
// Down keeps the additive schema: stripping enum values would invalidate retained rows.
migrate((db) => {
  const dao = new Dao(db);
  const collection = dao.findCollectionByNameOrId('mail_outbox');
  function include(fieldName, required) {
    const field = collection.schema.getFieldByName(fieldName);
    const values = field.options.values;
    const next = [];
    for (let i = 0; i < values.length; i++) next[next.length] = values[i];
    for (let i = 0; i < required.length; i++) {
      let found = false;
      for (let j = 0; j < next.length; j++) if (next[j] === required[i]) found = true;
      if (!found) next[next.length] = required[i];
    }
    field.options.values = next;
  }
  include('category', ['comment_reply_notification', 'comment_report_notification', 'comment_verification']);
  include('template_key', ['comment_reply', 'comment_report', 'comment_verification']);
  dao.saveCollection(collection);
}, (db) => {});
