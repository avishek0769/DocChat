import prisma from "../utils/prismaClient.js";
import redis from "../utils/redis.js";
import asyncHandler from "../utils/asyncHandler.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { ApiError } from "../utils/ApiError.js";
import {
    LLM_MODELS,
    PROVIDERS_BASE_URLS,
    MEM0_ENABLED,
    DAILY_TOKEN_BUDGET,
    estimateUsageCostUsd,
} from "../utils/constants.js";
import OpenAI from "openai";
import { qdrant, treeindex } from "../utils/ragClients.js";
import { decryptApiKey } from "../utils/decrypt.js";
import { generateVectorEmbeddings } from "../utils/ragUtilities.js";
import { buildMessagesForLLM } from "../utils/contextBuilder.js";
import { MemoryClient } from "mem0ai";
import PDFDocument from "pdfkit";
import { createAuditEvent } from "../utils/audit.js";

let memory = null;
if (MEM0_ENABLED) {
    if (process.env.MEM0_API_KEY) {
        memory = new MemoryClient({ apiKey: process.env.MEM0_API_KEY });
    } else {
        console.warn(
            "WARNING: MEM0_ENABLED is true, but MEM0_API_KEY is not set in environment variables. Mem0 integration is disabled.",
        );
    }
}

// Daily token budget tracked per user per UTC day.
const dailyBudgetKey = (userId) => `tokenBudget:${userId}:${new Date().toISOString().slice(0, 10)}`;

const startOfUtcDay = () => {
    const now = new Date();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
};

const secondsUntilUtcMidnight = () =>
    Math.ceil((startOfUtcDay().getTime() + 86400000 - Date.now()) / 1000);

const getAvailableModels = asyncHandler(async (req, res) => {
    const apikeys = await prisma.apiKey.findMany({
        where: { userId: req.user.id },
        orderBy: { createdAt: "asc" },
    });
    if (!apikeys.length) {
        return res
            .status(200)
            .json(
                new ApiResponse(
                    200,
                    { models: [] },
                    "No API keys found. Please create an API key to access the models.",
                ),
            );
    }

    let models = [];
    apikeys.map((key) => {
        models.push(...LLM_MODELS[key.provider]);
    });
    Array.from(new Set(models)).sort();

    return res
        .status(200)
        .json(new ApiResponse(200, { models }, "Available models retrieved successfully."));
});

const sendMessage = asyncHandler(async (req, res) => {
    const { userPrompt, model, provider, chatId } = req.body;

    if (DAILY_TOKEN_BUDGET) {
        const budgetKey = dailyBudgetKey(req.user.id);
        let tokensUsedToday = await redis.get(budgetKey);

        if (tokensUsedToday === null) {
            const usage = await prisma.usageEvents.aggregate({
                where: { userId: req.user.id, timestamp: { gte: startOfUtcDay() } },
                _sum: { inputTokens: true, outputTokens: true },
            });
            tokensUsedToday = (usage._sum.inputTokens || 0) + (usage._sum.outputTokens || 0);
            await redis.set(budgetKey, tokensUsedToday, "EX", secondsUntilUtcMidnight());
        } else {
            tokensUsedToday = Number(tokensUsedToday);
        }

        if (tokensUsedToday >= DAILY_TOKEN_BUDGET) {
            throw new ApiError(
                429,
                `Daily token budget reached: ${tokensUsedToday} of ${DAILY_TOKEN_BUDGET} tokens used today. Resets at 00:00 UTC.`,
            );
        }
    }

    const chat = await prisma.chat.findUnique({
        where: { id: chatId },
        include: {
            chatSources: {
                orderBy: { createdAt: "asc" },
                include: {
                    documentTree: true,
                },
            },
        },
    });
    if (!chat) {
        throw new ApiError(404, "Chat not found.");
    }

    if (chat.status === "QUEUED" || chat.status === "PROCESSING") {
        throw new ApiError(409, "Chat is still indexing your docs — please try again in a moment.");
    }

    if (chat.status === "FAILED") {
        throw new ApiError(
            409,
            "Chat ingestion failed. Please re-ingest the documentation or check the docs URL and try again.",
        );
    }
    let openai;
    let modelId = model;
    let apiKeyId = null;

    if (provider == "DEFAULT") {
        if (model === "default-1") modelId = "dots-studio/dots-3-note-preview:free";
        else if (model === "default-2") modelId = "nvidia/nemotron-3-ultra-550b-a55b:free";
        else throw new ApiError(400, "Invalid model selection for default provider.");

        openai = new OpenAI({
            baseURL: "https://openrouter.ai/api/v1",
            apiKey: process.env.OPENROUTER_LLM_API_KEY,
        });
    } else {
        const apiKey = await prisma.apiKey.findFirst({
            where: {
                userId: req.user.id,
                provider,
            },
            orderBy: { createdAt: "asc" },
        });

        if (!apiKey) {
            throw new ApiError(
                400,
                `No API key found for this provider (${provider}). Please configure it in your settings.`,
            );
        }
        apiKeyId = apiKey.id;
        if (apiKey.userId !== req.user.id) {
            throw new ApiError(403, "You do not have access to this API key.");
        }
        if (!LLM_MODELS[apiKey.provider]?.includes(model)) {
            throw new ApiError(400, "Invalid model for the selected API key.");
        }

        openai = new OpenAI({
            baseURL: PROVIDERS_BASE_URLS[apiKey.provider],
            apiKey: decryptApiKey(apiKey.encryptedKey, apiKey.iv, apiKey.tag),
        });
    }

    let relevantSources = [];
    let relevantNodes = [];
    let relevantNodeIds = [];

    if (!chat.chatSources[0].isVectorLess) {
        const userPromptEmbeddings = await generateVectorEmbeddings(userPrompt);

        let allDensePoints = [];
        let allKeywordPoints = [];

        const calculateTermFrequency = (text, queryTerms) => {
            if (!text) return 0;
            const lowerText = text.toLowerCase();
            return queryTerms.reduce((count, term) => {
                let termCount = 0;
                let index = lowerText.indexOf(term);
                while (index !== -1) {
                    termCount++;
                    index = lowerText.indexOf(term, index + term.length);
                }
                return count + termCount;
            }, 0);
        };

        const queryTerms = userPrompt
            .toLowerCase()
            .replace(/[^\w\s]/g, "")
            .split(/\s+/)
            .filter((t) => t.length > 2);

        for (const source of chat.chatSources) {
            if (!source.collectionName) continue;

            try {
                await qdrant.createPayloadIndex(source.collectionName, {
                    field_name: "body",
                    field_schema: "text",
                });
            } catch (e) {
                // Ignore index exists or other non-fatal indexing errors
            }

            const denseTask = qdrant.query(source.collectionName, {
                query: userPromptEmbeddings,
                limit: 10,
                with_payload: true,
                score_threshold: 0.35,
            });

            const keywordTask = qdrant.scroll(source.collectionName, {
                filter: {
                    must: [{ key: "body", match: { text: userPrompt } }],
                },
                limit: 20,
                with_payload: true,
            });

            const [denseResults, keywordResults] = await Promise.all([denseTask, keywordTask]);

            if (denseResults?.points?.length) {
                allDensePoints.push(...denseResults.points);
            }

            if (keywordResults?.points?.length) {
                const scoredKeywordPoints = keywordResults.points.map((pt) => {
                    const score = calculateTermFrequency(pt.payload.body, queryTerms);
                    return { ...pt, local_score: score };
                });
                scoredKeywordPoints.sort((a, b) => b.local_score - a.local_score);
                allKeywordPoints.push(...scoredKeywordPoints);
            }
        }

        allDensePoints.sort((a, b) => b.score - a.score);
        allKeywordPoints.sort((a, b) => b.local_score - a.local_score);

        const fusedScores = {};
        const fusedPayloads = {};
        const k = 60;

        allDensePoints.forEach((pt, index) => {
            if (!fusedScores[pt.id]) fusedScores[pt.id] = 0;
            fusedScores[pt.id] += 1 / (k + index + 1);
            fusedPayloads[pt.id] = pt;
        });

        allKeywordPoints.forEach((pt, index) => {
            if (!fusedScores[pt.id]) fusedScores[pt.id] = 0;
            fusedScores[pt.id] += 1 / (k + index + 1);
            if (!fusedPayloads[pt.id]) fusedPayloads[pt.id] = pt;
        });

        const sortedFusedIds = Object.keys(fusedScores).sort((a, b) => fusedScores[b] - fusedScores[a]);
        const topFusedPoints = sortedFusedIds.slice(0, 5).map((id) => ({
            ...fusedPayloads[id],
            score: fusedScores[id],
        }));

        relevantSources = topFusedPoints;
    } else {
        const docTree = await prisma.documentTree.findUnique({
            where: { id: chat.collectionName },
        });
    }

    let systemInstructions = "You are a helpful assistant for answering questions. \n";
    if (relevantSources.length || relevantNodes.length) {
        systemInstructions +=
            "Use the provided documentation sources to answer. If the answer isn't in the sources, say you don't know. Be concise, use Markdown, and wrap code in triple backticks.";
    } else {
        systemInstructions += "Answer the user's greeting or general question directly.";
    }

    let memories = [];
    if (MEM0_ENABLED && memory) {
        try {
            memories =
                (await memory.search(userPrompt, {
                    user_id: req.user.id,
                    limit: 5,
                })) || [];
        } catch (error) {
            console.error("Mem0 search error (non-fatal):", error.message);
        }
    }

    const messages = await prisma.chatMessage.findMany({
        where: { chatId },
        take: -40,
        orderBy: { createdAt: "asc" },
    });

    const messagesForLLM = buildMessagesForLLM({
        systemInstructions,
        relevantSources,
        relevantNodes,
        memories,
        history: messages,
        userPrompt,
    });

    const stream = await openai.chat.completions.create({
        model: modelId,
        messages: messagesForLLM,
        stream: true,
        stream_options: { include_usage: true },
    });

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");

    let llmResponse = "";
    let inputTokens = 0;
    let outputTokens = 0;

    try {
        for await (const chunk of stream) {
            const content = chunk.choices[0]?.delta?.content || "";

            if (chunk.usage) {
                inputTokens = chunk.usage.prompt_tokens;
                outputTokens = chunk.usage.completion_tokens;
            }
            if (content) {
                llmResponse += content;
                res.write(content);
            }
        }
    } catch (error) {
        res.write(
            `\n\ndata: {"error": "Stream ended with error: ${error.message.replace(/\n/g, " ")}"}\n\n`,
        );
    } finally {
        res.end();
    }

    if (llmResponse.trim()) {
        if (MEM0_ENABLED && memory) {
            try {
                await memory.add(
                    [
                        { role: "user", content: userPrompt },
                        { role: "assistant", content: llmResponse },
                    ],
                    {
                        user_id: req.user.id,
                        custom_instructions:
                            "Note: Store this interaction history for future reference.",
                    },
                );
            } catch (error) {
                console.error("Mem0 add error (non-fatal):", error.message);
            }
        }

        const chatMessage = await prisma.chatMessage.create({
            data: {
                chatId,
                llmModel: model,
                llmResponse,
                userPrompt,
            },
        });

        if (relevantSources.length) {
            await prisma.chatMessageSource.createMany({
                data: relevantSources.map((point) => ({
                    chunkText: point.payload.body,
                    heading: point.payload.title,
                    pageUrl: point.payload.url,
                    chatMessageId: chatMessage.id,
                    score: Math.round(point.score * 100),
                })),
            });
        }
        if (relevantNodes.length) {
            await prisma.chatMessageSource.createMany({
                data: relevantNodes.map((node) => ({
                    chunkText: node.data,
                    heading: node.heading,
                    pageUrl: node.pageUrl,
                    chatMessageId: chatMessage.id,
                })),
            });
        }

        const usageCost = estimateUsageCostUsd({
            provider: provider === "DEFAULT" ? "DEFAULT" : apiKey.provider,
            model,
            inputTokens,
            outputTokens,
        });

        let usageEventData = {
            userId: req.user.id,
            messageId: chatMessage.id,
            inputTokens,
            outputTokens,
            chatId: chat.id,
            estimatedCostUsd: usageCost.estimatedCostUsd,
            priceVersion: usageCost.priceVersion,
        };
        if (model != "default" && provider != "DEFAULT" && apiKeyId) {
            usageEventData = {
                ...usageEventData,
                apikeyId: apiKeyId,
            };
        }
        await prisma.usageEvents.create({
            data: usageEventData,
        });

        await createAuditEvent("message.sent", req.user.id, chat.id, {
            chatMessageId: chatMessage.id,
            model,
            provider,
            inputTokens,
            outputTokens,
        });
        if (DAILY_TOKEN_BUDGET) {
            const budgetKey = dailyBudgetKey(req.user.id);
            await redis.incrby(budgetKey, (inputTokens || 0) + (outputTokens || 0));
            await redis.expire(budgetKey, secondsUntilUtcMidnight());
        }
    }
});

const getChatMessages = asyncHandler(async (req, res) => {
    const { chatId } = req.params;
    const limit = Number(req.query.limit ?? 50);
    const cursor = req.query.cursor || undefined;

    const chat = await prisma.chat.findUnique({
        where: { id: chatId },
    });

    if (!chat) {
        throw new ApiError(404, "Chat not found.");
    }

    const messages = await prisma.chatMessage.findMany({
        where: { chatId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit + 1,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        include: { sourceChunks: true },
    });

    const hasMore = messages.length > limit;
    const pageMessages = hasMore ? messages.slice(0, limit) : messages;
    const nextCursor = hasMore ? pageMessages[pageMessages.length - 1]?.id || null : null;
    const orderedMessages = pageMessages.reverse();

    if (!orderedMessages.length) {
        return res
            .status(200)
            .json(
                new ApiResponse(
                    200,
                    { messages: [], nextCursor: null, hasMore: false },
                    "No messages found for this chat.",
                ),
            );
    }

    const messagesWithMeta = orderedMessages.map(({ sourceChunks, ...msg }) => ({
        ...msg,
        hasSystemInstructions: sourceChunks.length > 0,
    }));

    return res
        .status(200)
        .json(
            new ApiResponse(
                200,
                { messages: messagesWithMeta, nextCursor, hasMore },
                "Chat messages retrieved successfully.",
            ),
        );
});

// NOTE: No relation between ChatMessage and Chat in the current schema
const exportChatMessages = asyncHandler(async (req, res) => {
    const { format = "txt" } = req.query;
    const { chatId } = req.params;

    const chat = await prisma.chat.findUnique({
        where: { id: chatId },
    });

    if (!chat) {
        throw new ApiError(404, "Chat not found.");
    }

    const messages = await prisma.chatMessage.findMany({
        where: { chatId },
        orderBy: { createdAt: "asc" },
    });

    const escapeForPlainText = (text) => text || "";

    const chatName = chat.name || "Untitled Chat";
    if (format === "md") {
        let markdown = `# ${chatName}\n\n`;

        messages.forEach((msg, index) => {
            markdown += `## Message ${index + 1}\n\n`;
            markdown += `### User\n\n${msg.userPrompt}\n\n`;
            markdown += `### Assistant\n\n${msg.llmResponse}\n\n`;
        });

        res.setHeader("Content-Type", "text/markdown; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="chat-export-${chatId}.md"`);

        return res.send(markdown);
    }
    const exportDate = new Date();
    const header = [
        "DocChat Conversation Export",
        "===========================",
        `Chat: ${chatName}`,
        `Chat ID: ${chatId}`,
        `Exported: ${exportDate.toLocaleString()}`,
        `Total Messages: ${messages.length * 2}`,
        "",
    ].join("\n");

    if (format === "pdf") {
        const doc = new PDFDocument();

        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", `attachment; filename="chat-export-${chatId}.pdf"`);

        doc.pipe(res);

        doc.fontSize(18).text(chatName);
        doc.moveDown();

        messages.forEach((msg, index) => {
            doc.fontSize(14).text(`Message ${index + 1}`);
            doc.moveDown(0.5);

            doc.fontSize(12).text("User:");
            doc.text(msg.userPrompt || "");
            doc.moveDown();

            doc.text("Assistant:");
            doc.text(msg.llmResponse || "");
            doc.moveDown();
        });

        doc.end();
        return;
    }

    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="chat-export-${chatId}.txt"`);
    res.setHeader("X-Accel-Buffering", "no");

    res.write(header);

    for (let i = 0; i < messages.length; i++) {
        const msg = messages[i];
        const msgNumber = i + 1;

        const userBlock = [
            "",
            `--- Message ${msgNumber} ---`,
            `[User] - ${new Date(msg.createdAt).toLocaleString()}`,
            "",
            escapeForPlainText(msg.userPrompt),
            "",
        ].join("\n");
        res.write(userBlock);

        const assistantBlock = [
            `--- Message ${msgNumber} ---`,
            `[Assistant] - ${new Date(msg.createdAt).toLocaleString()}`,
            `Model: ${msg.llmModel || "Unknown"}`,
            "",
            escapeForPlainText(msg.llmResponse),
            "",
        ].join("\n");
        res.write(assistantBlock);
    }

    res.write("\n--- End of Conversation ---\n");
    res.end();
});

const getChatMessageSources = asyncHandler(async (req, res) => {
    const { messageId } = req.params;

    // Fetch the message with its parent chat to check ownership
    const message = await prisma.chatMessage.findUnique({
        where: { id: messageId },
        include: {
            chat: {
                select: { userId: true },
            },
        },
    });

    // Message does not exist
    if (!message) {
        throw new ApiError(404, "Message not found.");
    }

    // Message exists but caller does not own the parent chat
    // Return 404 (not 403) so we don't reveal the resource exists
    if (message.chat.userId !== req.user.id) {
        throw new ApiError(404, "Message not found.");
    }

    // Ownership verified — fetch sources
    const messageSources = await prisma.chatMessageSource.findMany({
        where: { chatMessageId: messageId },
        orderBy: { createdAt: "asc" },
    });

    if (!messageSources.length) {
        return res
            .status(200)
            .json(
                new ApiResponse(200, { messageSources: [] }, "No sources found for this chat message."),
            );
    }

    return res
        .status(200)
        .json(new ApiResponse(200, { messageSources }, "Chat message sources retrieved successfully."));
});
const getSharedChatMessageSources = asyncHandler(async (req, res) => {
    const { shareToken, messageId } = req.params;

    const chat = await prisma.chat.findUnique({
        where: { shareToken },
    });

    if (!chat) {
        throw new ApiError(404, "Shared chat not found");
    }

    const message = await prisma.chatMessage.findUnique({
        where: { id: messageId },
    });

    if (!message || message.chatId !== chat.id) {
        throw new ApiError(404, "Message not found.");
    }

    const messageSources = await prisma.chatMessageSource.findMany({
        where: { chatMessageId: messageId },
        orderBy: { createdAt: "asc" },
    });

    if (!messageSources.length) {
        return res
            .status(200)
            .json(
                new ApiResponse(200, { messageSources: [] }, "No sources found for this chat message."),
            );
    }

    return res
        .status(200)
        .json(new ApiResponse(200, { messageSources }, "Chat message sources retrieved successfully."));
});

const getSharedChatMessages = asyncHandler(async (req, res) => {
    const { shareToken } = req.params;

    const chat = await prisma.chat.findUnique({
        where: { shareToken },
    });

    if (!chat) {
        throw new ApiError(404, "Shared chat not found");
    }

    const messages = await prisma.chatMessage.findMany({
        where: { chatId: chat.id },
        orderBy: { createdAt: "asc" },
        include: { sourceChunks: true },
    });

    if (!messages.length) {
        return res
            .status(200)
            .json(new ApiResponse(200, { messages: [] }, "No messages found for this chat."));
    }

    const messagesWithMeta = messages.map(({ sourceChunks, ...msg }) => ({
        ...msg,
        hasSystemInstructions: sourceChunks.length > 0,
    }));

    return res
        .status(200)
        .json(
            new ApiResponse(
                200,
                { messages: messagesWithMeta },
                "Chat messages retrieved successfully.",
            ),
        );
});

export {
    sendMessage,
    getAvailableModels,
    getChatMessages,
    getChatMessageSources,
    exportChatMessages,
    getSharedChatMessages,
    getSharedChatMessageSources,
};
