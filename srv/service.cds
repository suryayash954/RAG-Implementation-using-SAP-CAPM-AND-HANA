using document from '../db/schema';

service DocumentService {
    // Entities for direct access
    entity Documents as projection on document.Documents;
    entity Chunks as projection on document.Chunks;
    entity Entities as projection on document.Entities;
    entity Relationships as projection on document.Relationships;
    entity ChunkEntities as projection on document.ChunkEntities;

    // Actions
    action ping() returns {
        message: String;
        timestamp: DateTime;
    };

    action checkEntityEmbeddings() returns {
        totalEntities: Integer;
        entitiesWithEmbeddings: Integer;
        entitiesWithoutEmbeddings: Integer;
        embeddingCoverage: String;
        sampleEntities: array of {
            id: UUID;
            name: String(500);
            type: String(100);
            hasEmbedding: Boolean;
            embeddingSize: Integer;
            embeddingPreview: array of Decimal;
        };
        recommendation: String;
    };

    action checkExistingEmbeddings() returns array of {
        id: UUID;
        sectionTitle: String;
        hasEmbeddingData: Boolean;
        dimension: Integer;
        isAllZeros: Boolean;
    };

    action testModel() returns {
        text: String;
        embeddingDimension: Integer;
        hasNonZeroValues: Boolean;
        nonZeroCount: Integer;
        first10Values: array of Decimal;
    };

    action listDocuments() returns array of Documents;

    action search(query: String, limit: Integer default 5) returns array of {
        documentId: UUID;
        filename: String;
        content: String;
        similarity: Decimal;
        chunkOrder: Integer;
    };

    action reprocess() returns {
        message: String;
    };

    action backfillEntityEmbeddings() returns {
        message: String;
    };

    // Ingests the HDI/HANA database schema (tables, columns, foreign keys)
    // into the knowledge graph as entities/relationships alongside document
    // content. Requires a live SAP HANA / HDI container connection.
    action ingestSchema() returns {
        message: String;
    };

    action ask(query: String, limit: Integer default 5) returns {
        answer: String;
        sources: array of {
            sectionTitle: String;
            similarity: Decimal;
            chunkOrder: Integer;
        };
    };

    // Knowledge-graph-enhanced retrieval
    action askGraph(query: String, limit: Integer default 5) returns {
        answer: String;
        relationships: array of String;
        sources: array of {
            sectionTitle: String;
            similarity: Decimal;
            chunkOrder: Integer;
        };
    };

    action truncateAll() returns { message: String; };

    action debugEntityEmbeddings() returns {
    totalEntities: Integer;
    sample: array of {
        id: UUID;
        name: String(500);
        type: String(100);
        hasEmbeddingField: Boolean;
        embeddingType: String;
        embeddingLength: Integer;
        embeddingIsBuffer: Boolean;
        float32Success: Boolean;
        float32Length: Integer;
        nonZeroCount: Integer;
        preview: array of Decimal;
        bufferPreview: String;
        error: String;
    };
    recommendation: String;
};

action setupGraphWorkspace() returns {
   message: String;
};
// Per-query (called inside askGraph, not directly by user)
// No need to expose this — it's internal to askGraph logic
// But if you want to test it standalone:
action testShortestPath(
   startEntityId : UUID,
   endEntityId   : UUID,
   maxHops       : Integer default 4
) returns array of {
   ID            : UUID;
   sourceEntityID: UUID;
   targetEntityID: UUID;
   relationType  : String;
   description   : String;
};

action testGraphProcedure() returns {
   sourceId    : String;
   targetId    : String;
   rawResult   : String;
   resultType  : String;
   isArray     : Boolean;
   keys        : array of String;
   error       : String;
   message     : String;
};

action checkOrphanedRelationships() returns {
   totalRelationships   : Integer;
   totalEntities        : Integer;
   orphanedRelationships: Integer;
};


    action askRemote(query: String, limit: Integer default 5) returns {
        answer: String;
        remoteContext: String;
    };
}
