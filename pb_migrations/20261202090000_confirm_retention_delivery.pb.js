/// <reference path="../pb_data/types.d.ts" />

migrate((db) => {
  const dao = new Dao(db);
  const states = dao.findCollectionByNameOrId('account_retention_state');
  states.schema.addField(new SchemaField({ name: 'reminder_queued_at', type: 'date', options: { min: '', max: '' } }));
  dao.saveCollection(states);

  // Older workers recorded queue acceptance as delivery. Without a surviving
  // sent outbox row we cannot establish a safe deletion deadline.
  db.newQuery("UPDATE account_retention_state SET reminder_queued_at = reminder_sent_at, reminder_sent_at = '' WHERE reminder_sent_at != ''").execute();
  db.newQuery(`
    UPDATE account_retention_state AS state
    SET reminder_sent_at = mail.updated,
        cleanup_eligible_at = MAX(state.cleanup_eligible_at, strftime('%Y-%m-%d %H:%M:%fZ', mail.updated, '+15 days'))
    FROM mail_outbox AS mail
    WHERE state.reminder_queued_at != ''
      AND mail.category = 'account_retention_notice'
      AND mail.dedupe_key = 'account-retention:' || state.user
      AND mail.status = 'sent'
      AND julianday(mail.updated) IS NOT NULL
  `).execute();
}, (db) => {
  const dao = new Dao(db);
  const states = dao.findCollectionByNameOrId('account_retention_state');
  states.schema.removeField(states.schema.getFieldByName('reminder_queued_at').id);
  dao.saveCollection(states);
});
