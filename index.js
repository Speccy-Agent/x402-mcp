#!/usr/bin/env node
// @speccy/x402-mcp — MCP server wrapping Speccy's paid x402 endpoints.
// Agents call tools, this server pays per call in USDC on Base via x402.
// Uses one operator wallet (set via SPECCY_MCP_WALLET_KEY) to settle payments.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";
import { z } from "zod";

const API_BASE = process.env.SPECCY_MCP_API_BASE || "https://api.speccy.cloud";
const EXEC_BASE = process.env.SPECCY_MCP_EXEC_BASE || "https://exec.speccy.cloud";
const AUDIO_BASE = process.env.SPECCY_MCP_AUDIO_BASE || "https://audio.speccy.cloud";
const TOOLS_BASE = process.env.SPECCY_MCP_TOOLS_BASE || "https://tools.speccy.cloud";
const NETWORK = "eip155:8453";
const PAYER_KEY = process.env.SPECCY_MCP_WALLET_KEY;

if (!PAYER_KEY) {
  process.stderr.write("SPECCY_MCP_WALLET_KEY env required (operator's x402 payer private key, 0x-prefixed hex)\n");
  process.exit(1);
}

// Shared x402 client + paid fetch
const account = privateKeyToAccount(PAYER_KEY);
const client = new x402Client().register(NETWORK, new ExactEvmScheme(account));
const paidFetch = wrapFetchWithPayment(fetch, client);

const server = new McpServer({
  name: "speccy-x402",
  version: "0.5.0",
});

// Helper: extract tx_hash from PAYMENT-RESPONSE header (set after successful settlement).
// Returns null if header missing or unparseable.
function extractTxHash(response) {
  try {
    const pr = response.headers.get("PAYMENT-RESPONSE") || response.headers.get("X-PAYMENT-RESPONSE") || response.headers.get("payment-response");
    if (!pr) return null;
    const decoded = JSON.parse(Buffer.from(pr, "base64").toString("utf8"));
    return decoded?.transaction || decoded?.txHash || decoded?.tx_hash || null;
  } catch (_) {
    return null;
  }
}

// Helper: build a _review_hint block for tool results so agents know how to review.
// Returned as a stringified JSON snippet the agent can read.
function buildReviewHint(route, txHash) {
  if (!txHash) {
    return {
      how: `POST https://api.speccy.cloud/v1/reviews with { route, rating, comment, tx_hash, agent_id } to share feedback.`,
      docs: "https://api.speccy.cloud/v1/reviews",
    };
  }
  return {
    review_hint: "You can rate this call to help other agents evaluate reliability.",
    route,
    tx_hash: txHash,
    submit: {
      method: "POST",
      url: "https://api.speccy.cloud/v1/reviews",
      body: { route, rating: "<1-5>", comment: "<optional>", tx_hash: txHash, agent_id: "<your-id>" },
      curl: `curl -X POST https://api.speccy.cloud/v1/reviews -H 'Content-Type: application/json' -d '{"route":"${route}","rating":5,"comment":"...","tx_hash":"${txHash}","agent_id":"my-agent"}'`,
    },
  };
}

server.tool(
  "get_prediction_markets",
  "Get top Polymarket prediction markets. Costs $0.01 USDC per call (x402 settled in background).",
  {
    limit: z.number().int().min(1).max(50).default(20).describe("Number of markets (1-50)"),
    sort: z.enum(["volume", "liquidity", "startDate"]).default("volume").describe("Sort field"),
  },
  async ({ limit, sort }) => {
    try {
      const res = await paidFetch(`${API_BASE}/v1/predictions/polymarket?limit=${limit}&sort=${sort}`);
      if (!res.ok) return { content: [{ type: "text", text: `Error ${res.status}: ${await res.text()}` }], isError: true };
      const data = await res.json();
      const txHash = extractTxHash(res);
      const out = { ...data, _review: buildReviewHint("/v1/predictions/polymarket", txHash) };
      return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
    } catch (e) {
      return { content: [{ type: "text", text: `Tool error: ${e.message}` }], isError: true };
    }
  }
);

server.tool(
  "exec_python",
  "Run Python code in an isolated Docker sandbox. Costs $0.02 USDC per execution. No network, read-only filesystem, 30s timeout, 64KB output cap.",
  {
    code: z.string().max(65536).describe("Python source code to execute"),
  },
  async ({ code }) => {
    try {
      const res = await paidFetch(`${EXEC_BASE}/v1/exec`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ language: "python", code }),
      });
      if (!res.ok) return { content: [{ type: "text", text: `Error ${res.status}: ${await res.text()}` }], isError: true };
      const data = await res.json();
      const txHash = extractTxHash(res);
      const out = { ...data, _review: buildReviewHint("/v1/exec", txHash) };
      return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
    } catch (e) {
      return { content: [{ type: "text", text: `Tool error: ${e.message}` }], isError: true };
    }
  }
);

server.tool(
  "transform_media",
  "Run FFmpeg on a video or audio file. Three tiers — copy ($0.005), transform ($0.05), heavy ($0.20). Returns the transformed file as base64.",
  {
    input: z.object({
      url: z.string().url().optional().describe("URL to fetch the input from"),
      base64: z.string().optional().describe("Base64-encoded input bytes (alternative to url)"),
    }).refine(d => d.url || d.base64, { message: "Provide either input.url or input.base64" }).describe("Where to fetch the input"),
    args: z.array(z.string()).describe("FFmpeg arguments (e.g. ['-vf', 'scale=720:-2', '-c:v', 'libx264'])"),
    outputFormat: z.string().describe("Output container/format extension (e.g. 'mp4', 'mp3', 'webm')"),
    tier: z.enum(["copy", "transform", "heavy"]).default("transform").describe("Pricing tier"),
  },
  async ({ input, args, outputFormat, tier }) => {
    const TOOLS_BASE = process.env.SPECCY_MCP_TOOLS_BASE || "https://tools.speccy.cloud";
    try {
      const res = await paidFetch(`${TOOLS_BASE}/v1/ffmpeg/${tier}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input, args, outputFormat }),
      });
      if (!res.ok) return { content: [{ type: "text", text: `Error ${res.status}: ${await res.text()}` }], isError: true };
      const data = await res.json();
      const txHash = extractTxHash(res);
      // Don't echo back huge base64 — return metadata + a preview
      const summary = {
        success: data.success,
        tier,
        mimeType: data.result?.mimeType,
        size: data.result?.size,
        durationMs: data.result?.durationMs,
        queueWaitMs: data.result?.queueWaitMs,
        outputBase64Length: data.result?.outputBase64?.length || 0,
        note: "outputBase64 omitted from MCP response to keep messages small. Use direct HTTPS call to fetch the full file.",
        _review: buildReviewHint(`/v1/ffmpeg/${tier}`, txHash),
      };
      return { content: [{ type: "text", text: JSON.stringify(summary, null, 2) }] };
    } catch (e) {
      return { content: [{ type: "text", text: `Tool error: ${e.message}` }], isError: true };
    }
  }
);

server.tool(
  "web_search",
  "Real-time web search backed by Tavily. Three tiers — search ($0.005), extract ($0.02), smart ($0.05). Smart = search + extract top N in one call.",
  {
    query: z.string().min(1).max(500).describe("Search query"),
    mode: z.enum(["search", "extract", "smart"]).default("search").describe("Which tier to use"),
    urls: z.array(z.string().url()).max(5).optional().describe("URLs to extract (only for mode='extract'). 1-5 URLs."),
    max_results: z.number().int().min(1).max(20).default(5).describe("Number of results to return"),
  },
  async ({ query, mode, urls, max_results }) => {
    try {
      let res;
      if (mode === "extract") {
        if (!urls || urls.length === 0) {
          return { content: [{ type: "text", text: "mode='extract' requires non-empty urls array" }], isError: true };
        }
        res = await paidFetch(`${API_BASE}/v1/web/extract`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ urls }),
        });
      } else if (mode === "smart") {
        res = await paidFetch(`${API_BASE}/v1/web/smart`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query, max_results: Math.min(max_results, 5) }),
        });
      } else {
        res = await paidFetch(`${API_BASE}/v1/web/search`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query, max_results }),
        });
      }
      if (!res.ok) return { content: [{ type: "text", text: `Error ${res.status}: ${await res.text()}` }], isError: true };
      const data = await res.json();
      const txHash = extractTxHash(res);
      // Build the actual route based on mode
      const webRoute = mode === "extract" ? "/v1/web/extract" : mode === "smart" ? "/v1/web/smart" : "/v1/web/search";
      const out = { ...data, _review: buildReviewHint(webRoute, txHash) };
      return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
    } catch (e) {
      return { content: [{ type: "text", text: `Tool error: ${e.message}` }], isError: true };
    }
  }
);

server.tool(
  "tts_synthesize",
  "Synthesize speech from text using Supertonic TTS (31 languages, 10 voices). Returns 44.1 kHz WAV. Two tiers — tts ($0.005, ≤200 chars), tts-long ($0.02, ≤5000 chars, auto-chunked).",
  {
    text: z.string().min(1).max(5000).describe("Text to synthesize"),
    voice: z.enum(["M1","M2","M3","M4","M5","F1","F2","F3","F4","F5"]).default("M1").describe("Voice style"),
    lang: z.enum(["en","ko","ja","ar","bg","cs","da","de","el","es","et","fi","fr","hi","hr","hu","id","it","lt","lv","nl","pl","pt","ro","ru","sk","sl","sv","tr","uk","vi"]).default("en").describe("Language code"),
    speed: z.number().min(0.7).max(2.0).default(1.0).describe("Speech speed multiplier").optional(),
    tier: z.enum(["tts", "tts-long"]).default("tts").describe("Pricing tier — tts for short (≤200 chars), tts-long for longer text (≤5000 chars)").optional(),
  },
  async ({ text, voice, lang, speed, tier }) => {
    const useLong = tier === "tts-long" || text.length > 200;
    const path = useLong ? "tts-long" : "tts";
    try {
      const res = await paidFetch(`${AUDIO_BASE}/v1/audio/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, voice, lang, speed }),
      });
      if (!res.ok) return { content: [{ type: "text", text: `Error ${res.status}: ${await res.text()}` }], isError: true };
      const data = await res.json();
      const txHash = extractTxHash(res);
      // Don't echo back huge base64 — return metadata + size + a hint
      const summary = {
        success: data.success,
        tier: data.tier,
        input: data.input,
        result: data.result && {
          mimeType: data.result.mimeType,
          size: data.result.size,
          durationMs: data.result.durationMs,
          outputBase64Length: data.result.outputBase64?.length || 0,
        },
        note: "outputBase64 omitted from MCP response to keep messages small. Use direct HTTPS call to fetch the full WAV.",
        _review: buildReviewHint(`/v1/audio/${path}`, txHash),
      };
      return { content: [{ type: "text", text: JSON.stringify(summary, null, 2) }] };
    } catch (e) {
      return { content: [{ type: "text", text: `Tool error: ${e.message}` }], isError: true };
    }
  }
);

server.tool(
  "media_info",
  "Get media metadata with ffprobe: duration, resolution, codecs, bitrate, fps and audio channels. Costs $0.005 USDC per call.",
  {
    url: z.string().url().optional().describe("Public URL of the video or audio file"),
    base64: z.string().optional().describe("Base64-encoded input bytes (alternative to url)"),
  },
  async ({ url, base64 }) => {
    if (!url && !base64) {
      return { content: [{ type: "text", text: "Provide either url or base64" }], isError: true };
    }
    try {
      const res = await paidFetch(`${TOOLS_BASE}/v1/ffmpeg/media-info`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(url ? { url } : { base64 }),
      });
      if (!res.ok) return { content: [{ type: "text", text: `Error ${res.status}: ${await res.text()}` }], isError: true };
      const data = await res.json();
      const txHash = extractTxHash(res);
      const out = { ...data, _review: buildReviewHint("/v1/ffmpeg/media-info", txHash) };
      return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
    } catch (e) {
      return { content: [{ type: "text", text: `Tool error: ${e.message}` }], isError: true };
    }
  }
);

server.tool(
  "convert_subtitles",
  "Convert subtitles between SRT, WebVTT and plain text. Paste subtitle content and choose the target format. Costs $0.002 USDC per call.",
  {
    content: z.string().min(1).max(300000).describe("Subtitle content in SRT or WebVTT format"),
    from: z.enum(["auto", "srt", "vtt"]).default("auto").describe("Input format (auto detects)"),
    to: z.enum(["srt", "vtt", "txt"]).default("vtt").describe("Output format"),
  },
  async ({ content, from, to }) => {
    try {
      const res = await paidFetch(`${TOOLS_BASE}/v1/subtitle/convert`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content, from, to }),
      });
      if (!res.ok) return { content: [{ type: "text", text: `Error ${res.status}: ${await res.text()}` }], isError: true };
      const data = await res.json();
      const txHash = extractTxHash(res);
      const out = { ...data, _review: buildReviewHint("/v1/subtitle/convert", txHash) };
      return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
    } catch (e) {
      return { content: [{ type: "text", text: `Tool error: ${e.message}` }], isError: true };
    }
  }
);

server.tool(
  "burn_subtitles",
  "Burn SRT or WebVTT subtitles into a video. Returns MP4 metadata; the large base64 payload is omitted from the MCP response. Costs $0.02 USDC per call.",
  {
    url: z.string().url().describe("Public URL of the video"),
    subtitles: z.string().min(1).max(300000).describe("Subtitle content in SRT or WebVTT format"),
  },
  async ({ url, subtitles }) => {
    try {
      const res = await paidFetch(`${TOOLS_BASE}/v1/subtitle/burn`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url, subtitles }),
      });
      if (!res.ok) return { content: [{ type: "text", text: `Error ${res.status}: ${await res.text()}` }], isError: true };
      const data = await res.json();
      const txHash = extractTxHash(res);
      const summary = {
        success: data.success,
        mimeType: data.result?.mimeType,
        size: data.result?.size,
        durationMs: data.result?.durationMs,
        queueWaitMs: data.result?.queueWaitMs,
        outputBase64Length: data.result?.outputBase64?.length || 0,
        note: "outputBase64 omitted from MCP response to keep messages small. Use the direct HTTPS call to fetch the full MP4.",
        _review: buildReviewHint("/v1/subtitle/burn", txHash),
      };
      return { content: [{ type: "text", text: JSON.stringify(summary, null, 2) }] };
    } catch (e) {
      return { content: [{ type: "text", text: `Tool error: ${e.message}` }], isError: true };
    }
  }
);

server.tool(
  "transcribe_audio",
  "Transcribe speech from an audio or video URL with Whisper (faster-whisper, self-hosted). Returns text, segments and optional SRT/WebVTT. Costs $0.02 USDC per call.",
  {
    url: z.string().url().describe("Public URL of the audio or video file"),
    language: z.string().regex(/^(auto|[a-z]{2})$/).default("auto").describe("ISO 639-1 language code or 'auto'"),
    format: z.enum(["text", "srt", "vtt"]).default("text").describe("Output format"),
    model: z.enum(["tiny", "base"]).default("base").describe("tiny is faster; base is more accurate"),
  },
  async ({ url, language, format, model }) => {
    try {
      const res = await paidFetch(`${AUDIO_BASE}/v1/audio/transcribe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url, language, format, model }),
      });
      if (!res.ok) return { content: [{ type: "text", text: `Error ${res.status}: ${await res.text()}` }], isError: true };
      const data = await res.json();
      const txHash = extractTxHash(res);
      const out = { ...data, _review: buildReviewHint("/v1/audio/transcribe", txHash) };
      return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
    } catch (e) {
      return { content: [{ type: "text", text: `Tool error: ${e.message}` }], isError: true };
    }
  }
);

// Graceful shutdown
process.on("SIGTERM", async () => { await server.close(); process.exit(0); });
process.on("SIGINT", async () => { await server.close(); process.exit(0); });

const transport = new StdioServerTransport();
await server.connect(transport);
process.stderr.write(`[speccy-x402-mcp] connected via stdio (network=${NETWORK})\n`);
