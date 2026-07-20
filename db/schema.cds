namespace document;

entity Documents {
    key ID : UUID;
    filename : String(500);
    filepath : String(1000);
    uploadedAt : Timestamp;
    textLength : Integer;
    fileSize : Integer;
    processed : Boolean;
}

entity Chunks {
    key ID : UUID;
    documentID : UUID;
    sectionTitle : String(500);
    content : LargeString;
    chunkOrder : Integer;
    embedding : LargeBinary;
}

// --- Knowledge graph entities ---

entity Entities {
    key ID : UUID;
    name : String(500);
    type : String(100);
    description : String(1000);
    sourceChunkID : UUID;
    documentID : UUID;
    embedding : LargeBinary;
}

entity Relationships {
    key ID : UUID;
    sourceEntityID : UUID not null;
    targetEntityID : UUID not null;
    relationType : String(200);
    description : String(1000);
    sourceChunkID : UUID;
}

entity ChunkEntities {
    key ID : UUID;
    chunkID : UUID;
    entityID : UUID;
}
