---
'@rushdb/connectors': patch
---

rushdb-sync: MongoDB streams page by a BSON Timestamp cursor and by a compound document `_id` (kept as canonical Extended JSON, so field order and the types inside survive). Before, such a stream was read from the start every cycle, with a warning that wrongly called its checkpoint old. An id or cursor of a type that still can't be paged by (binary data that is not a UUID, a regular expression, MinKey/MaxKey, code) now fails its stream with an error naming the field and type, before anything is sent.
