CREATE TABLE IF NOT EXISTS resource_checkpoints (library TEXT PRIMARY KEY,stream TEXT NOT NULL,cursor TEXT NOT NULL,position INTEGER NOT NULL,high_water INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS resource_images (library TEXT NOT NULL,stream TEXT NOT NULL,image BLOB NOT NULL,PRIMARY KEY(library,stream));
CREATE TABLE IF NOT EXISTS resource_active (library TEXT PRIMARY KEY,stream TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS resource_retired (library TEXT NOT NULL,stream TEXT NOT NULL,PRIMARY KEY(library,stream));
CREATE TABLE IF NOT EXISTS resource_documents (library TEXT NOT NULL,stream TEXT NOT NULL,kind TEXT NOT NULL,id TEXT NOT NULL,generation INTEGER NOT NULL,body TEXT,PRIMARY KEY(library,stream,kind,id));
CREATE TABLE IF NOT EXISTS resource_outcomes (library TEXT NOT NULL,stream TEXT NOT NULL,operation TEXT NOT NULL,outcome TEXT NOT NULL,PRIMARY KEY(library,stream,operation));
CREATE TABLE IF NOT EXISTS resource_requests (library TEXT NOT NULL,operation TEXT NOT NULL,request BLOB NOT NULL,PRIMARY KEY(library,operation));
CREATE TABLE IF NOT EXISTS resource_receipt_projections (library TEXT PRIMARY KEY);
