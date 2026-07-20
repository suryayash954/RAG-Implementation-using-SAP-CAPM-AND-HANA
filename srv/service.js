const cds = require('@sap/cds');
const fs = require('fs').promises;
const path = require('path');
const { pipeline } = require('@xenova/transformers');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

console.log('🔵 service.js LOADED');

module.exports = cds.service.impl(async function () {
    console.log('🔵 Service implementation starting');
    const db = await cds.connect.to('db');
    console.log('✅ Connected to database');

    console.log('🟡 Loading embedding model (first time: 1-2 minutes)...');
    let embedder;
    try {
        embedder = await pipeline('feature-extraction', 'Xenova/bge-base-en-v1.5');
        console.log('✅ Model loaded');
    } catch (err) {
        console.error('❌ Model failed:', err.message);
        return;
    }

    const docsFolder = path.join(__dirname, '..', 'documents');
    console.log(`📁 Documents folder: ${docsFolder}`);

    try {
        await fs.access(docsFolder);
        const files = await fs.readdir(docsFolder);
        console.log(`📄 Found ${files.length} files`);
        for (const file of files) {
            const existing = await db.run(
                SELECT.from('document_Documents').where({ filename: file })
            );
            if (existing.length === 0 && !file.startsWith('.')) {
                console.log(`📖 Processing: ${file}`);
                await processDocument(file, path.join(docsFolder, file), db, embedder);
            }
        }
    } catch (err) {
        console.log(`📁 Creating documents folder...`);
        await fs.mkdir(docsFolder, { recursive: true });
    }

    // =========================================================================
    // Handlers
    // =========================================================================

    this.on('ping', async () => {
        console.log('🏓 Ping');
        return { message: 'pong', timestamp: new Date().toISOString() };
    });

    this.on('truncateAll', async () => {
        const tables = [
            'DOCUMENT_CHUNKENTITIES',
            'DOCUMENT_CHUNKS',
            'DOCUMENT_ENTITIES',
            'DOCUMENT_DOCUMENTS',
            'DOCUMENT_RELATIONSHIPS'
        ];
        try {
            for (const table of tables) {
                await db.run(`TRUNCATE TABLE "${table}"`);
            }
            return { message: 'All tables truncated successfully.' };
        } catch (err) {
            console.error('Truncate failed:', err);
            return { error: err.message };
        }
    });

    this.on('checkExistingEmbeddings', async () => {
        const chunks = await db.run(
            SELECT.from('document_Chunks').columns('ID', 'sectionTitle', 'embedding').limit(3)
        );
        await resolveStreamEmbeddings(chunks);
        const results = [];
        for (const chunk of chunks) {
            let hasNonZero = false;
            let dimension = 0;
            if (chunk.embedding) {
                try {
                    const arr = new Float32Array(
                        chunk.embedding.buffer,
                        chunk.embedding.byteOffset,
                        chunk.embedding.length / 4
                    );
                    dimension = arr.length;
                    hasNonZero = arr.filter(v => v !== 0).length > 0;
                } catch (err) {
                    console.log(`  ⚠️ Could not parse embedding for chunk ${chunk.ID}:`, err.message);
                }
            }
            results.push({
                id: chunk.ID,
                sectionTitle: chunk.sectionTitle?.substring(0, 50),
                hasEmbeddingData: hasNonZero,
                dimension: dimension,
                isAllZeros: dimension > 0 && !hasNonZero
            });
        }
        return results;
    });

    this.on('testModel', async () => {
        console.log('🔬 Testing embedding model...');
        const testText = 'sample test query';
        const embedding = await generateEmbedding(testText, embedder);
        const nonZeroCount = embedding.filter(v => v !== 0).length;
        return {
            text: testText,
            embeddingDimension: embedding.length,
            hasNonZeroValues: nonZeroCount > 0,
            nonZeroCount: nonZeroCount,
            first10Values: embedding.slice(0, 10)
        };
    });

    this.on('listDocuments', async () => {
        console.log('📄 List documents');
        return await db.run(SELECT.from('document_Documents'));
    });

    this.on('search', async (req) => {
        const { query, limit = 5 } = req.data;
        console.log(`🔍 Search: "${query}"`);
        if (!query) return [];
        const queryEmbedding = await generateEmbedding(query, embedder, true);
        const { Chunks } = cds.entities('document');
        const chunks = await db.run(
            SELECT.from(Chunks).columns('ID', 'documentID', 'content', 'sectionTitle', 'chunkOrder', 'embedding')
        );
        await resolveStreamEmbeddings(chunks);
        const results = [];
        for (const chunk of chunks) {
            if (!chunk.embedding || !chunk.content) {
                console.log(`  ⚠️ Skipping chunk ${chunk.ID} - missing embedding or content`);
                continue;
            }
            try {
                const embedding = new Float32Array(
                    chunk.embedding.buffer,
                    chunk.embedding.byteOffset,
                    chunk.embedding.length / 4
                );
                const similarity = cosineSimilarity(queryEmbedding, embedding);
                results.push({
                    documentId: chunk.documentID,
                    content: chunk.content ? chunk.content.substring(0, 400) : '[No content]',
                    similarity: similarity,
                    chunkOrder: chunk.chunkOrder
                });
            } catch (err) {
                console.log(`  ⚠️ Error processing chunk ${chunk.ID}:`, err.message);
            }
        }
        if (results.length === 0) return [];
        results.sort((a, b) => b.similarity - a.similarity);
        const topResults = results.slice(0, limit);
        for (const result of topResults) {
            const doc = await db.run(
                SELECT.one.from('document_Documents').where({ ID: result.documentId })
            );
            result.filename = doc?.filename || 'Unknown';
        }
        return topResults;
    });

    this.on('ask', async (req) => {
        const { query, limit = 5 } = req.data;
        if (!query) return { answer: '', sources: [] };
        const queryEmbedding = await generateEmbedding(query, embedder, true);
        const { Chunks } = cds.entities('document');
        const chunks = await db.run(
            SELECT.from(Chunks).columns('ID', 'documentID', 'content', 'sectionTitle', 'chunkOrder', 'embedding')
        );
        await resolveStreamEmbeddings(chunks);
        const scored = chunks
            .filter(c => c.embedding && c.content)
            .map(c => {
                const embeddingFloat32 = new Float32Array(
                    c.embedding.buffer,
                    c.embedding.byteOffset,
                    c.embedding.length / 4
                );
                return { ...c, similarity: cosineSimilarity(queryEmbedding, embeddingFloat32) };
            })
            .sort((a, b) => b.similarity - a.similarity)
            .slice(0, limit);
        const context = scored
            .map((c, i) => `[Source ${i + 1}: ${c.sectionTitle}]\n${c.content}`)
            .join('\n\n---\n\n');
        const prompt = `You are a helpful assistant answering questions based ONLY on the provided context from internal documents. If the answer isn't in the context, say so clearly — do not make up information.
Context:
${context}
Question: ${query}
Answer:`;
        const answer = await callGemini(prompt);
        return {
            answer,
            sources: scored.map(c => ({
                sectionTitle: c.sectionTitle,
                similarity: c.similarity,
                chunkOrder: c.chunkOrder
            }))
        };
    });

    this.on('askGraph', async (req) => {
        const { query, limit = 5 } = req.data;
        if (!query) return { answer: '', relationships: [], sources: [] };
        const { Chunks, Entities, Relationships, ChunkEntities } = cds.entities('document');

        const queryEmbedding = await generateEmbedding(query, embedder, true);
        const allChunks = await db.run(
            SELECT.from(Chunks).columns('ID', 'documentID', 'content', 'sectionTitle', 'chunkOrder', 'embedding')
        );
        await resolveStreamEmbeddings(allChunks);
        const vectorResults = allChunks
            .filter(c => c.embedding && c.content)
            .map(c => {
                const embeddingFloat32 = new Float32Array(
                    c.embedding.buffer,
                    c.embedding.byteOffset,
                    c.embedding.length / 4
                );
                return { ...c, similarity: cosineSimilarity(queryEmbedding, embeddingFloat32) };
            })
            .sort((a, b) => b.similarity - a.similarity)
            .slice(0, limit);

        const allEntities = await db.run(
            SELECT.from(Entities).columns('ID', 'name', 'type', 'description', 'embedding')
        );
        await resolveStreamEmbeddings(allEntities);
        const ENTITY_SIMILARITY_THRESHOLD = 0.2;
        const ENTITY_TOP_K = 5;
        const isSchemaQuery = /table|column|schema|field|database|hdi/i.test(query);
        let seedEntities = [];
        let scoredEntities = [];

        if (isSchemaQuery) {
            const queryLower = query.toLowerCase();
            const schemaMatches = allEntities
                .filter(e => e.type === 'HDI_TABLE' || e.type === 'HDI_COLUMN')
                .map(e => {
                    const nameLower = e.name.toLowerCase();
                    let score = 0;
                    if (queryLower.includes(nameLower)) score += 3;
                    if (nameLower.split('.').some(part => queryLower.includes(part.toLowerCase()))) score += 2;
                    return { ...e, score };
                })
                .filter(e => e.score > 0)
                .sort((a, b) => b.score - a.score)
                .slice(0, ENTITY_TOP_K);
            if (schemaMatches.length > 0) {
                seedEntities = schemaMatches;
                console.log(`  📊 Schema query — seed entities: ${seedEntities.map(e => e.name).join(', ')}`);
            }
        }

        if (seedEntities.length === 0) {
            scoredEntities = allEntities
                .filter(e => e.embedding)
                .map(e => {
                    const emb = new Float32Array(
                        e.embedding.buffer,
                        e.embedding.byteOffset,
                        e.embedding.length / 4
                    );
                    return { ...e, similarity: cosineSimilarity(queryEmbedding, emb) };
                })
                .sort((a, b) => b.similarity - a.similarity);
            seedEntities = scoredEntities
                .filter(e => e.similarity >= ENTITY_SIMILARITY_THRESHOLD)
                .slice(0, ENTITY_TOP_K);
            if (seedEntities.length === 0 && scoredEntities.length > 0) {
                seedEntities = scoredEntities.slice(0, 1);
            }
            if (allEntities.length > 0 && scoredEntities.length === 0) {
                console.log('  ⚠️ Entities exist but none have embeddings — run backfillEntityEmbeddings');
            }
        }

        const topChunkIds = vectorResults.map(c => c.ID);
        let contentEntities = [];
        if (topChunkIds.length > 0 && !isSchemaQuery) {
            const links = await db.run(
                SELECT.from(ChunkEntities).where({ chunkID: { in: topChunkIds } })
            );
            const contentEntityIds = [...new Set(links.map(l => l.entityID))]
                .filter(id => !seedEntities.some(s => s.ID === id));
            if (contentEntityIds.length > 0) {
                contentEntities = allEntities
                    .filter(e => contentEntityIds.includes(e.ID))
                    .slice(0, 5);
            }
        }

        const relatedEntityIds = new Set(seedEntities.map(e => e.ID));
        const pathEdgeIds = new Set();
        const pathEdges = [];

        function addEdge(edge) {
            if (!edge?.ID) return;
            if (!pathEdgeIds.has(edge.ID)) {
                pathEdgeIds.add(edge.ID);
                pathEdges.push(edge);
            }
            if (edge.sourceEntityID) relatedEntityIds.add(edge.sourceEntityID);
            if (edge.targetEntityID) relatedEntityIds.add(edge.targetEntityID);
        }

        const MAX_HOPS = 4;
        let allRelationships = null;
        let adjacency = null;

        async function ensureAdjacency() {
            if (!allRelationships) {
                allRelationships = await db.run(SELECT.from(Relationships));
                adjacency = buildAdjacency(allRelationships);
            }
        }

        if (isSchemaQuery && seedEntities.length > 0) {
            console.log('  📊 Using neighbor traversal for schema seeds');
            for (const seed of seedEntities) {
                const neighborEdges = await queryNeighborEdgesHANA(db, seed.ID);
                console.log(`  📊 ${seed.name} has ${neighborEdges.length} neighbor edges`);
                neighborEdges.forEach(addEdge);
            }
        } else if (contentEntities.length > 0) {
            for (const seed of seedEntities) {
                for (const target of contentEntities) {
                    console.log(`  🔗 Traversing: ${seed.name} → ${target.name}`);
                    const hanaEdges = await queryShortestPathHANA(db, seed.ID, target.ID, MAX_HOPS);
                    if (hanaEdges && hanaEdges.length > 0) {
                        console.log(`  ✅ HANA Graph returned ${hanaEdges.length} edges`);
                        hanaEdges.forEach(addEdge);
                    } else {
                        console.log(`  ↩️ No path found, getting neighbors of ${seed.name}`);
                        const neighborEdges = await queryNeighborEdgesHANA(db, seed.ID);
                        if (neighborEdges.length > 0) {
                            neighborEdges.forEach(addEdge);
                        } else {
                            await ensureAdjacency();
                            for (const { edge } of adjacency.get(seed.ID) || []) addEdge(edge);
                        }
                    }
                }
            }
        } else {
            for (const seed of seedEntities) {
                const neighborEdges = await queryNeighborEdgesHANA(db, seed.ID);
                if (neighborEdges.length > 0) {
                    neighborEdges.forEach(addEdge);
                } else {
                    await ensureAdjacency();
                    for (const { edge } of adjacency.get(seed.ID) || []) addEdge(edge);
                }
            }
        }

        const MAX_EDGES = 15;
        const entitySimilarity = new Map(scoredEntities.map(e => [e.ID, e.similarity || 0]));
        const rankedEdges = pathEdges
            .map(edge => ({
                edge,
                score: Math.max(
                    entitySimilarity.get(edge.sourceEntityID) || 0,
                    entitySimilarity.get(edge.targetEntityID) || 0
                )
            }))
            .sort((a, b) => b.score - a.score)
            .slice(0, MAX_EDGES)
            .map(x => x.edge);

        let graphChunks = [];
        if (relatedEntityIds.size > 0) {
            const chunkLinks = await db.run(
                SELECT.from(ChunkEntities).where({ entityID: { in: [...relatedEntityIds] } })
            );
            const chunkIds = [...new Set(chunkLinks.map(l => l.chunkID))].filter(Boolean);
            if (chunkIds.length > 0) {
                graphChunks = await db.run(
                    SELECT.from(Chunks).where({ ID: { in: chunkIds } })
                );
            }
        }

        const mergedMap = new Map();
        for (const c of vectorResults) mergedMap.set(c.ID, c);
        for (const c of graphChunks) {
            if (!mergedMap.has(c.ID)) mergedMap.set(c.ID, { ...c, similarity: null });
        }
        const merged = [...mergedMap.values()];

        const entityIdToName = new Map(allEntities.map(e => [e.ID, e.name]));
        const graphLines = rankedEdges
            .map(rel => {
                const sourceName = entityIdToName.get(rel.sourceEntityID) || rel.sourceEntityID;
                const targetName = entityIdToName.get(rel.targetEntityID) || rel.targetEntityID;
                return `${sourceName} --${rel.relationType}--> ${targetName}`;
            })
            .filter((line, idx, arr) => arr.indexOf(line) === idx);
        const graphSection = graphLines.length > 0
            ? `Knowledge Graph Relationships:\n${graphLines.join('\n')}\n\n`
            : '';

        const schemaEntities = [...relatedEntityIds]
            .map(id => allEntities.find(e => e.ID === id))
            .filter(e => e?.type === 'HDI_TABLE' || e?.type === 'HDI_COLUMN');
        const schemaContext = schemaEntities.length > 0
            ? `Database Schema Information:\n${schemaEntities
                .map(e => `${e.name} (${e.type}): ${e.description}`)
                .join('\n')}\n\n`
            : '';

        const context = merged
            .map((c, i) => `[Source ${i + 1}: ${c.sectionTitle}]\n${c.content}`)
            .join('\n\n---\n\n');
        const fullContext = schemaContext + context;

        const prompt = `You are a helpful assistant answering questions based ONLY on the provided context from internal documents and database schema. If the answer isn't in the context, say so clearly — do not make up information.
The knowledge graph relationships below show how relevant entities are structurally connected (extracted from source documents and/or the underlying database schema). Use them to reason about dependencies, sequence, ownership, and structure. Use the document excerpts for actual detail and wording. If the graph and text conflict, trust the document excerpts and note the discrepancy.
${graphSection}Document Context:
${fullContext}
Question: ${query}
Answer:`;
        const answer = await callGemini(prompt);
        return {
            answer,
            relationships: graphLines,
            sources: merged.map(c => ({
                sectionTitle: c.sectionTitle,
                similarity: c.similarity,
                chunkOrder: c.chunkOrder
            }))
        };
    });

    this.on('askRemote', async (req) => {
        const { query, limit = 5 } = req.data;
        if (!query) return { answer: '', remoteContext: '' };
        const searchResp = await fetch('https://spm-development-dev-rag-test-srv.cfapps.us21.hana.ondemand.com/odata/v4/pdfvector/searchSimilar', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query, limit })
        });
        if (!searchResp.ok) {
            const errText = await searchResp.text();
            console.error('Remote search failed:', searchResp.status, errText);
            return { answer: `Error calling remote search: ${searchResp.status}`, remoteContext: '' };
        }
        const searchData = await searchResp.json();
        const remoteQuestion = searchData.question || query;
        const remoteContext = searchData.context || '';
        if (!remoteContext) {
            return { answer: 'No context returned from remote service.', remoteContext: '' };
        }
        const prompt = `You are a helpful assistant answering questions based ONLY on the provided context from internal documents. If the answer isn't in the context, say so clearly.
Context:
${remoteContext}
Question: ${remoteQuestion}
Answer:`;
        const answer = await callGemini(prompt);
        return {
            answer,
            remoteContext: remoteContext.substring(0, 1000)
        };
    });

    this.on('backfillEntityEmbeddings', async () => {
        const { Entities } = cds.entities('document');
        const entities = await db.run(
            SELECT.from(Entities).columns('ID', 'name', 'description', 'embedding')
        );
        let updated = 0;
        for (const entity of entities) {
            if (entity.embedding) continue;
            const embeddingText = `${entity.name}: ${entity.description || ''}`.trim();
            const embedding = await generateEmbedding(embeddingText, embedder);
            const embeddingBuffer = Buffer.from(new Float32Array(embedding).buffer);
            await db.run(
                UPDATE('document_Entities').set({ embedding: embeddingBuffer }).where({ ID: entity.ID })
            );
            updated++;
        }
        return { message: `Backfilled embeddings for ${updated} entities` };
    });

    this.on('ingestSchema', async () => {
        console.log('📊 Ingesting HDI/HANA schema into Knowledge Graph...');
        try {
            const result = await ingestSchemaFromHDI(db, embedder);
            return {
                message: `Schema ingested: ${result.tables} tables, ${result.columns} columns, ${result.relationships} relationships`
            };
        } catch (err) {
            console.error('❌ Schema ingestion failed:', err.message);
            return {
                message: `Schema ingestion failed: ${err.message}. Requires live SAP HANA / HDI connection.`
            };
        }
    });

    this.on('setupGraphWorkspace', async () => {
        console.log('🔧 Setting up HANA Graph Workspace...');
        const results = [];
        const schemaResult = await db.run(`SELECT CURRENT_SCHEMA AS SCHEMA_NAME FROM DUMMY`);
        const schemaName = schemaResult[0]?.SCHEMA_NAME || schemaResult[0]?.schema_name;
        console.log('  Actual schema name:', schemaName);
        const cols = await db.run(`
            SELECT TABLE_NAME, COLUMN_NAME
            FROM SYS.TABLE_COLUMNS
            WHERE SCHEMA_NAME = CURRENT_SCHEMA
            AND TABLE_NAME IN ('DOCUMENT_ENTITIES', 'DOCUMENT_RELATIONSHIPS')
            ORDER BY TABLE_NAME, POSITION
        `);
        console.log('  Physical columns found:', cols.length, cols.slice(0, 4));
        try {
            await db.run(`DROP GRAPH WORKSPACE "DOCUMENT_KG"`);
            results.push('✅ Dropped existing graph workspace');
        } catch (err) {
            results.push(`ℹ️ Drop workspace: ${err.message}`);
        }
        try {
            await db.run(`
                CREATE GRAPH WORKSPACE "DOCUMENT_KG"
                    EDGE TABLE "DOCUMENT_RELATIONSHIPS"
                        SOURCE COLUMN "SOURCEENTITYID"
                        TARGET COLUMN "TARGETENTITYID"
                        KEY COLUMN "ID"
                    VERTEX TABLE "DOCUMENT_ENTITIES"
                        KEY COLUMN "ID"
            `);
            results.push('✅ Graph workspace created');
        } catch (err) {
            results.push(`❌ Graph workspace failed: ${err.message}`);
        }
        try { await db.run(`DROP TYPE "TT_KG_PATH_EDGES"`); } catch (err) { /* ignore */ }
        try {
            await db.run(`
                CREATE TYPE "TT_KG_PATH_EDGES" AS TABLE (
                    "ID"             NVARCHAR(36),
                    "SOURCEENTITYID" NVARCHAR(36),
                    "TARGETENTITYID" NVARCHAR(36),
                    "RELATIONTYPE"   NVARCHAR(200),
                    "DESCRIPTION"    NVARCHAR(1000)
                )
            `);
            results.push('✅ Table type created');
        } catch (err) {
            results.push(`❌ Table type failed: ${err.message}`);
        }
        try { await db.run(`DROP PROCEDURE "KG_SHORTEST_PATH"`); } catch (err) { /* ignore */ }
        try {
            await db.run(`
                CREATE OR REPLACE PROCEDURE "KG_SHORTEST_PATH" (
                    IN  i_startId  NVARCHAR(36),
                    IN  i_endId    NVARCHAR(36),
                    IN  i_maxHops  BIGINT,
                    OUT o_hops     BIGINT,
                    OUT o_edges    "TT_KG_PATH_EDGES"
                )
                LANGUAGE GRAPH READS SQL DATA
                AS BEGIN
                    GRAPH g = Graph("${schemaName}", "DOCUMENT_KG");
                    VERTEX v_start = Vertex(:g, :i_startId);
                    VERTEX v_end   = Vertex(:g, :i_endId);
                    WeightedPath<BIGINT> p = Shortest_Path(:g, :v_start, :v_end, 'ANY');
                    o_hops = Length(:p);
                    o_edges = SELECT :e."ID",
                                     :e."SOURCEENTITYID",
                                     :e."TARGETENTITYID",
                                     :e."RELATIONTYPE",
                                     :e."DESCRIPTION"
                              FOREACH e IN Edges(:p);
                END
            `);
            results.push('✅ GraphScript procedure created');
        } catch (err) {
            results.push(`❌ Procedure failed: ${err.message}`);
        }
        console.log('Results:', results);
        return { message: results.join(' | ') };
    });

    this.on('testGraphProcedure', async () => {
        const rel = await db.run(`
            SELECT TOP 1 SOURCEENTITYID, TARGETENTITYID
            FROM "DOCUMENT_RELATIONSHIPS"
            WHERE SOURCEENTITYID IS NOT NULL
            AND TARGETENTITYID IS NOT NULL
        `);
        if (!rel || rel.length === 0) {
            return { message: 'No relationships found in table' };
        }
        const sourceId = rel[0].SOURCEENTITYID ?? rel[0].sourceEntityID;
        const targetId = rel[0].TARGETENTITYID ?? rel[0].targetEntityID;
        console.log(`Testing path: ${sourceId} → ${targetId}`);
        try {
            const result = await db.run(
                `CALL "KG_SHORTEST_PATH"(?, ?, ?, ?, ?)`,
                [sourceId, targetId, 4]
            );
            console.log('Raw CALL result:', JSON.stringify(result));
            return {
                sourceId,
                targetId,
                rawResult: JSON.stringify(result),
                resultType: typeof result,
                isArray: Array.isArray(result),
                keys: result ? Object.keys(result) : []
            };
        } catch (err) {
            return { error: err.message, sourceId, targetId };
        }
    });

    this.on('checkOrphanedRelationships', async () => {
        const result = await db.run(`
            SELECT COUNT(*) AS ORPHAN_COUNT
            FROM "DOCUMENT_RELATIONSHIPS" r
            WHERE NOT EXISTS (
                SELECT 1 FROM "DOCUMENT_ENTITIES" e
                WHERE e."ID" = r."SOURCEENTITYID"
            )
            OR NOT EXISTS (
                SELECT 1 FROM "DOCUMENT_ENTITIES" e
                WHERE e."ID" = r."TARGETENTITYID"
            )
        `);
        const total = await db.run(`SELECT COUNT(*) AS TOTAL FROM "DOCUMENT_RELATIONSHIPS"`);
        const entities = await db.run(`SELECT COUNT(*) AS TOTAL FROM "DOCUMENT_ENTITIES"`);
        return {
            totalRelationships: total[0]?.TOTAL ?? total[0]?.total,
            totalEntities: entities[0]?.TOTAL ?? entities[0]?.total,
            orphanedRelationships: result[0]?.ORPHAN_COUNT ?? result[0]?.orphan_count
        };
    });

    this.on('testShortestPath', async (req) => {
        const { startEntityId, endEntityId, maxHops = 4 } = req.data;
        const edges = await queryShortestPathHANA(db, startEntityId, endEntityId, maxHops);
        return edges || [];
    });

    this.on('reprocess', async () => {
        console.log('🔄 Reprocessing all documents');
        await db.run(DELETE.from('document_ChunkEntities'));
        await db.run(DELETE.from('document_Relationships'));
        await db.run(DELETE.from('document_Entities'));
        await db.run(DELETE.from('document_Chunks'));
        await db.run(DELETE.from('document_Documents'));
        const files = await fs.readdir(docsFolder);
        for (const file of files) {
            if (!file.startsWith('.')) {
                await processDocument(file, path.join(docsFolder, file), db, embedder);
            }
        }
        return { message: 'Reprocessing complete' };
    });

    console.log('✅ Handlers registered');
});

// =============================================================================
// HANA Graph helpers
// =============================================================================

async function queryShortestPathHANA(db, startId, endId, maxHops) {
    try {
        const result = await db.run(
            `CALL "KG_SHORTEST_PATH"(?, ?, ?, ?, ?)`,
            [startId, endId, maxHops]
        );
        const raw = result?.O_EDGES || result?.o_edges || result?.[1] || [];
        if (!Array.isArray(raw)) {
            console.log('  ⚠️ O_EDGES is not an array:', typeof raw);
            return [];
        }
        return raw.map(row => ({
            ID: row.ID ?? row.id,
            sourceEntityID: row.SOURCEENTITYID ?? row.sourceEntityID,
            targetEntityID: row.TARGETENTITYID ?? row.targetEntityID,
            relationType: row.RELATIONTYPE ?? row.relationType,
            description: row.DESCRIPTION ?? row.description
        }));
    } catch (err) {
        console.log('  ⚠️ HANA graph traversal failed, falling back to JS BFS:', err.message);
        return null;
    }
}

async function queryNeighborEdgesHANA(db, entityId) {
    try {
        const result = await db.run(`
            SELECT "ID", "SOURCEENTITYID", "TARGETENTITYID", "RELATIONTYPE", "DESCRIPTION"
            FROM "DOCUMENT_RELATIONSHIPS"
            WHERE "SOURCEENTITYID" = '${entityId}'
            OR "TARGETENTITYID" = '${entityId}'
        `);
        return result.map(row => ({
            ID: row.ID ?? row.id,
            sourceEntityID: row.SOURCEENTITYID ?? row.sourceEntityID,
            targetEntityID: row.TARGETENTITYID ?? row.targetEntityID,
            relationType: row.RELATIONTYPE ?? row.relationType,
            description: row.DESCRIPTION ?? row.description
        }));
    } catch (err) {
        console.log('  ⚠️ Neighbor query failed:', err.message);
        return [];
    }
}

// =============================================================================
// Document processing
// =============================================================================

async function processDocument(filename, filepath, db, embedder) {
    try {
        const buffer = await fs.readFile(filepath);
        const text = await extractText(buffer, filename);
        if (!text || text.length < 100) {
            console.log(`  ⚠️ Skipping ${filename} - no text`);
            return;
        }
        const chunks = createChunks(text);
        console.log(`  Created ${chunks.length} chunks for ${filename}`);
        const docId = cds.utils.uuid();
        const now = new Date().toISOString();
        await db.run(INSERT.into('document_Documents').entries({
            ID: docId,
            filename: filename,
            filepath: filepath,
            uploadedAt: now,
            textLength: text.length,
            fileSize: buffer.length,
            processed: true
        }));
        console.log(`  Storing ${chunks.length} chunks with embeddings...`);
        for (let i = 0; i < chunks.length; i++) {
            const chunk = chunks[i];
            const embedding = await generateEmbedding(chunk.content, embedder);
            const floatArray = new Float32Array(embedding);
            const embeddingBuffer = Buffer.from(floatArray.buffer);
            const chunkId = cds.utils.uuid();
            await db.run(INSERT.into('document_Chunks').entries({
                ID: chunkId,
                documentID: docId,
                content: chunk.content,
                sectionTitle: chunk.title,
                chunkOrder: i,
                embedding: embeddingBuffer
            }));
            try {
                const extracted = await extractEntitiesAndRelations(chunk.content, chunk.title);
                await storeGraphData(extracted, chunkId, docId, db, embedder);
            } catch (err) {
                console.log(`  ⚠️ Graph extraction failed for chunk ${i}:`, err.message);
            }
            if ((i + 1) % 50 === 0) {
                console.log(`  Processed ${i + 1}/${chunks.length} chunks`);
            }
        }
        console.log(`✅ Processed ${filename} (${chunks.length} chunks, ${text.length} chars)`);
    } catch (err) {
        console.error(`❌ Error: ${filename} -`, err.message);
    }
}

// =============================================================================
// Chunking
// =============================================================================

function createChunks(text) {
    const MAX_CHARS = 1600;
    const MIN_CHARS = 100;
    const OVERLAP = 150;
    const headingPattern = /^(?:\d+(?:\.\d+)*\.?\s+\S|#{1,4}\s+\S|[A-Z][A-Za-z0-9 ]{0,80}:\s*$)/gm;
    const headingMatches = [...text.matchAll(headingPattern)];
    let chunks = [];
    if (headingMatches.length > 1) {
        chunks = chunksFromHeadings(text, headingMatches, MAX_CHARS, OVERLAP, MIN_CHARS);
    }
    if (chunks.length === 0) {
        chunks = chunksFromParagraphs(text, MAX_CHARS, OVERLAP, MIN_CHARS);
    }
    if (chunks.length === 0) {
        chunks = chunksFromFixedSize(text, MAX_CHARS, OVERLAP, MIN_CHARS);
    }
    const sizes = chunks.map(c => c.content.length);
    if (sizes.length > 0) {
        const avgSize = sizes.reduce((a, b) => a + b, 0) / sizes.length;
        console.log(`  ✅ Created ${chunks.length} chunks (avg ${Math.round(avgSize)} chars)`);
    }
    return chunks.map((c, i) => ({ ...c, chunkOrder: i }));
}

function chunksFromHeadings(text, headingMatches, maxChars, overlap, minChars) {
    const sections = [];
    for (let i = 0; i < headingMatches.length; i++) {
        const start = headingMatches[i].index;
        const end = i + 1 < headingMatches.length ? headingMatches[i + 1].index : text.length;
        const raw = text.substring(start, end).trim();
        if (raw.length === 0) continue;
        const firstLine = raw.split('\n')[0].trim();
        const title = firstLine.substring(0, 150) || `Section ${i + 1}`;
        sections.push({ title, content: raw });
    }
    const finalChunks = [];
    for (const section of sections) {
        if (section.content.length <= maxChars) {
            if (section.content.length >= minChars) finalChunks.push(section);
        } else {
            const subChunks = splitBySize(section.content, section.title, maxChars, overlap, minChars);
            finalChunks.push(...subChunks);
        }
    }
    return finalChunks;
}

function chunksFromParagraphs(text, maxChars, overlap, minChars) {
    const paragraphs = text.split(/\n\s*\n/).map(p => p.trim()).filter(p => p.length > 0);
    const chunks = [];
    let currentChunk = '';
    let sectionNum = 1;
    for (const para of paragraphs) {
        if ((currentChunk.length + para.length) > maxChars && currentChunk.length > 0) {
            chunks.push({ title: `Section ${sectionNum}`, content: currentChunk.trim() });
            sectionNum++;
            const overlapTail = currentChunk.slice(-overlap);
            currentChunk = overlapTail + '\n\n' + para;
        } else {
            currentChunk += (currentChunk ? '\n\n' : '') + para;
        }
    }
    if (currentChunk.trim().length >= minChars) {
        chunks.push({ title: `Section ${sectionNum}`, content: currentChunk.trim() });
    }
    return chunks;
}

function chunksFromFixedSize(text, maxChars, overlap, minChars) {
    const chunks = [];
    for (let i = 0; i < text.length; i += maxChars - overlap) {
        let chunk = text.substring(i, i + maxChars);
        const lastPeriod = chunk.lastIndexOf('.');
        const lastNewline = chunk.lastIndexOf('\n');
        const breakPoint = Math.max(lastPeriod, lastNewline);
        if (breakPoint > maxChars / 2) chunk = chunk.substring(0, breakPoint + 1);
        if (chunk.trim().length >= minChars) {
            chunks.push({ title: `Section ${Math.floor(i / maxChars) + 1}`, content: chunk.trim() });
        }
    }
    return chunks;
}

function splitBySize(content, title, maxChars, overlap, minChars) {
    const chunks = [];
    let part = 1;
    for (let i = 0; i < content.length; i += maxChars - overlap) {
        let segment = content.substring(i, i + maxChars);
        const lastPeriod = segment.lastIndexOf('.');
        const lastNewline = segment.lastIndexOf('\n');
        const breakPoint = Math.max(lastPeriod, lastNewline);
        if (breakPoint > maxChars / 2) segment = segment.substring(0, breakPoint + 1);
        if (segment.trim().length >= minChars) {
            chunks.push({ title: `${title} (part ${part})`, content: segment.trim() });
            part++;
        }
    }
    return chunks;
}

// =============================================================================
// Graph traversal helpers (JS BFS fallback)
// =============================================================================

function buildAdjacency(relationships) {
    const adjacency = new Map();
    for (const rel of relationships) {
        if (!adjacency.has(rel.sourceEntityID)) adjacency.set(rel.sourceEntityID, []);
        if (!adjacency.has(rel.targetEntityID)) adjacency.set(rel.targetEntityID, []);
        adjacency.get(rel.sourceEntityID).push({ neighborId: rel.targetEntityID, edge: rel });
        adjacency.get(rel.targetEntityID).push({ neighborId: rel.sourceEntityID, edge: rel });
    }
    return adjacency;
}

function bfsShortestPath(adjacency, startId, targetId, maxHops) {
    if (startId === targetId) return [];
    const visited = new Set([startId]);
    let queue = [{ id: startId, path: [] }];
    let depth = 0;
    while (queue.length > 0 && depth < maxHops) {
        const nextQueue = [];
        depth++;
        for (const { id, path } of queue) {
            for (const { neighborId, edge } of adjacency.get(id) || []) {
                if (visited.has(neighborId)) continue;
                const newPath = [...path, edge];
                if (neighborId === targetId) return newPath;
                visited.add(neighborId);
                nextQueue.push({ id: neighborId, path: newPath });
            }
        }
        queue = nextQueue;
    }
    return null;
}

// =============================================================================
// Knowledge graph extraction from documents (Gemini)
// =============================================================================

async function extractEntitiesAndRelations(chunkContent, chunkTitle) {
    const prompt = `Extract entities and relationships from the following document excerpt.
Return ONLY valid JSON, no markdown, no explanation.
Format:
{
  "entities": [
    { "name": "...", "type": "...", "description": "..." }
  ],
  "relationships": [
    { "source": "...", "target": "...", "type": "...", "description": "..." }
  ]
}
Guidelines:
- Entity types: Role, Process, System, Document, Concept, Rule, Condition, Organization, or any relevant category.
- Relationship types: short verb phrases (e.g. "requires", "precedes", "triggers", "is_part_of", "references", "owns").
- Be aggressive — if two entities appear in the same sentence or paragraph, infer a relationship even if not explicitly stated.
- Keep entity names concise and consistent (reuse the same name for the same real-world thing).
- If nothing meaningful can be extracted, return empty arrays.
Section: ${chunkTitle}
Text:
${chunkContent}`;
    let text;
    try {
        text = await callGemini(prompt);
    } catch (err) {
        console.log('  ⚠️ Gemini extraction call failed:', err.message);
        return { entities: [], relationships: [] };
    }
    text = text.trim().replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```\s*$/i, '');
    try {
        return JSON.parse(text);
    } catch (err) {
        console.log('  ⚠️ Failed to parse graph extraction JSON, skipping chunk');
        return { entities: [], relationships: [] };
    }
}

async function upsertEntity(db, embedder, { name, type, description, sourceChunkID = null, documentID = null }) {
    const existing = await db.run(SELECT.one.from('document_Entities').where({ name }));
    if (existing) return existing.ID;
    const entityId = cds.utils.uuid();
    const embeddingText = `${name}: ${description || ''}`.trim();
    const embedding = await generateEmbedding(embeddingText, embedder);
    const embeddingBuffer = Buffer.from(new Float32Array(embedding).buffer);
    await db.run(INSERT.into('document_Entities').entries({
        ID: entityId,
        name,
        type,
        description: description || '',
        sourceChunkID,
        documentID,
        embedding: embeddingBuffer
    }));
    return entityId;
}

async function storeGraphData(extracted, chunkId, docId, db, embedder) {
    const entityNameToId = {};
    for (const ent of extracted.entities || []) {
        if (!ent.name) continue;
        const entityId = await upsertEntity(db, embedder, {
            name: ent.name,
            type: ent.type || 'Unknown',
            description: ent.description || '',
            sourceChunkID: chunkId,
            documentID: docId
        });
        entityNameToId[ent.name] = entityId;
        await db.run(INSERT.into('document_ChunkEntities').entries({
            ID: cds.utils.uuid(),
            chunkID: chunkId,
            entityID: entityId
        }));
    }
    for (const rel of extracted.relationships || []) {
        const sourceId = entityNameToId[rel.source];
        const targetId = entityNameToId[rel.target];
        if (!sourceId || !targetId) {
            console.log(`  ⚠️ Skipping relationship: "${rel.source}" → "${rel.target}" (name not found in extracted entities)`);
            continue;
        }
        await db.run(INSERT.into('document_Relationships').entries({
            ID: cds.utils.uuid(),
            sourceEntityID: sourceId,
            targetEntityID: targetId,
            relationType: rel.type || 'related_to',
            description: rel.description || '',
            sourceChunkID: chunkId
        }));
    }
}

// =============================================================================
// HDI/HANA schema ingestion
// =============================================================================

async function ingestSchemaFromHDI(db, embedder) {
    const EXCLUDED_TABLES = new Set([
        'DOCUMENT_DOCUMENTS',
        'DOCUMENT_CHUNKS',
        'DOCUMENT_ENTITIES',
        'DOCUMENT_RELATIONSHIPS',
        'DOCUMENT_CHUNKENTITIES'
    ]);
    const warnings = [];
    const tableNameToEntityId = {};
    let columnCount = 0;
    let relationshipCount = 0;

    console.log('  Reading tables from HDI container...');
    let tables = [];
    try {
        tables = await db.run(`
            SELECT TABLE_NAME, COMMENTS
            FROM SYS.TABLES
            WHERE SCHEMA_NAME = CURRENT_SCHEMA
            AND IS_COLUMN_TABLE = 'TRUE'
        `);
        console.log(`  Found ${tables.length} tables`);
    } catch (err) {
        warnings.push(`Table read failed: ${err.message}`);
        console.log('  ⚠️ Table read failed:', err.message);
    }
    for (const table of tables) {
        const tableName = table.TABLE_NAME ?? table.table_name;
        if (EXCLUDED_TABLES.has(tableName)) continue;
        const entityId = await upsertEntity(db, embedder, {
            name: tableName,
            type: 'HDI_TABLE',
            description: table.COMMENTS || table.comments || tableName
        });
        tableNameToEntityId[tableName] = entityId;
    }

    console.log('  Reading columns from HDI container...');
    let columns = [];
    try {
        columns = await db.run(`
            SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE_NAME, COMMENTS
            FROM SYS.TABLE_COLUMNS
            WHERE SCHEMA_NAME = CURRENT_SCHEMA
            ORDER BY TABLE_NAME, POSITION
        `);
        console.log(`  Found ${columns.length} columns`);
        columnCount = columns.length;
    } catch (err) {
        warnings.push(`Column read failed: ${err.message}`);
        console.log('  ⚠️ Column read failed:', err.message);
    }
    for (const col of columns) {
        const tableName = col.TABLE_NAME ?? col.table_name;
        const columnName = col.COLUMN_NAME ?? col.column_name;
        const dataType = col.DATA_TYPE_NAME ?? col.data_type_name ?? '';
        const comments = col.COMMENTS ?? col.comments ?? '';
        if (EXCLUDED_TABLES.has(tableName)) continue;
        const parentTableEntityId = tableNameToEntityId[tableName];
        if (!parentTableEntityId) continue;
        const columnEntityId = await upsertEntity(db, embedder, {
            name: `${tableName}.${columnName}`,
            type: 'HDI_COLUMN',
            description: `${dataType}${comments ? ' - ' + comments : ''}`
        });
        await db.run(INSERT.into('document_Relationships').entries({
            ID: cds.utils.uuid(),
            sourceEntityID: columnEntityId,
            targetEntityID: parentTableEntityId,
            relationType: 'belongs_to',
            description: `${columnName} is a column of ${tableName}`,
            sourceChunkID: null
        }));
        relationshipCount++;
    }

    console.log('  Reading foreign key relationships from HDI container...');
    let fks = [];
    try {
        fks = await db.run(`
            SELECT TABLE_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
            FROM SYS.REFERENTIAL_CONSTRAINTS
            WHERE SCHEMA_NAME = CURRENT_SCHEMA
        `);
        console.log(`  Found ${fks.length} foreign key relationships`);
    } catch (err) {
        warnings.push(`Foreign key read failed: ${err.message}`);
        console.log('  ⚠️ Foreign key read failed:', err.message);
    }
    for (const fk of fks) {
        const tableName = fk.TABLE_NAME ?? fk.table_name;
        const refTableName = fk.REFERENCED_TABLE_NAME ?? fk.referenced_table_name;
        const colName = fk.COLUMN_NAME ?? fk.column_name;
        const refColName = fk.REFERENCED_COLUMN_NAME ?? fk.referenced_column_name;
        const sourceId = tableNameToEntityId[tableName];
        const targetId = tableNameToEntityId[refTableName];
        if (!sourceId || !targetId) continue;
        await db.run(INSERT.into('document_Relationships').entries({
            ID: cds.utils.uuid(),
            sourceEntityID: sourceId,
            targetEntityID: targetId,
            relationType: 'references',
            description: `${tableName}.${colName} references ${refTableName}.${refColName}`,
            sourceChunkID: null
        }));
        relationshipCount++;
    }
    if (warnings.length > 0) {
        console.log(`  ⚠️ Schema ingestion completed with ${warnings.length} warning(s): ${warnings.join(' | ')}`);
    }
    console.log('✅ HDI schema ingested into KG successfully');
    return {
        tables: Object.keys(tableNameToEntityId).length,
        columns: columnCount,
        relationships: relationshipCount
    };
}

// =============================================================================
// Gemini
// =============================================================================

async function callGemini(prompt) {
    const model = genAI.getGenerativeModel({ model: 'gemini-2.5-flash' });
    const result = await model.generateContent(prompt);
    return result.response.text();
}

// =============================================================================
// Embeddings / similarity
// =============================================================================

async function generateEmbedding(text, embedder, isQuery = false) {
    const prefix = isQuery ? 'Represent this sentence for searching relevant passages: ' : '';
    const normalized = (prefix + text).substring(0, 2000);
    const result = await embedder(normalized, { pooling: 'mean', normalize: true });
    return Array.from(result.data);
}

function cosineSimilarity(a, b) {
    let dot = 0, normA = 0, normB = 0;
    for (let i = 0; i < a.length; i++) {
        dot += a[i] * b[i];
        normA += a[i] * a[i];
        normB += b[i] * b[i];
    }
    return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

async function resolveStreamEmbeddings(items) {
    for (const item of items) {
        if (item.embedding && typeof item.embedding.pipe === 'function') {
            const buffers = [];
            for await (const data of item.embedding) buffers.push(data);
            item.embedding = Buffer.concat(buffers);
        }
    }
}

// =============================================================================
// Text extraction
// =============================================================================

async function extractText(buffer, filename) {
    const ext = filename.split('.').pop().toLowerCase();
    if (ext === 'txt' || ext === 'md') {
        return buffer.toString('utf-8');
    } else if (ext === 'pdf') {
        const pdfParse = require('pdf-parse');
        const data = await pdfParse(buffer);
        return data.text;
    } else if (ext === 'docx') {
        const mammoth = require('mammoth');
        const result = await mammoth.extractRawText({ buffer: buffer });
        return result.value;
    }
    return '';
}