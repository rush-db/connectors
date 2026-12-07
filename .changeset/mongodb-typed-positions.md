---
'@rushdb/connectors': patch
---

rushdb-sync: MongoDB streams now read past their first page. A page position is stored as JSON, so an ObjectId or UUID `_id` and a date cursor were compared as strings in the next page's filter, and MongoDB never matches a string against an ObjectId, UUID or date. A collection with such ids and no cursor stopped after its first page, and a stream with a date cursor found no rows after its first checkpoint. Positions now record the type of these values (`idType`, `cursorType`) and the MongoDB driver restores it.

Checkpoints saved before this release don't record the type. After upgrading, run `rushdb-sync once --full` once for MongoDB streams with a cursor so their checkpoint is saved again with the type.
