import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { RTCPeerConnection, RTCRtpCodecParameters } from "werift";

interface CodexAuth {
  tokens?: {
    access_token?: string;
    account_id?: string;
  };
}

function loadCodexAuth() {
  const authPath = join(homedir(), ".codex", "auth.json");
  const raw = JSON.parse(readFileSync(authPath, "utf8")) as CodexAuth;
  const accessToken = raw.tokens?.access_token;
  const accountId = raw.tokens?.account_id;
  if (!accessToken) {
    throw new Error(`No tokens.access_token found in ${authPath}`);
  }
  return { accessToken, accountId };
}

async function main() {
  const { accessToken, accountId } = loadCodexAuth();
  console.log("[1] Loaded ~/.codex/auth.json", {
    hasAccessToken: Boolean(accessToken),
    accountId: accountId ? `${accountId.slice(0, 8)}...` : undefined,
  });

  const baseHeaders: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    "User-Agent": "Skydive/1.0 (macOS) SkydiveEvents/1",
    "OAI-Client-Version": "26.1217.1002610",
    "X-Skydive-Preview": "1",
  };
  if (accountId) {
    baseHeaders["ChatGPT-Account-ID"] = accountId;
  }

  // Step 1: Check usage endpoint
  console.log("[2] Checking https://chatgpt.com/backend-api/wham/usage ...");
  const usageRes = await fetch("https://chatgpt.com/backend-api/wham/usage", {
    headers: baseHeaders,
  });
  console.log("    usage status:", usageRes.status, usageRes.statusText);

  // Step 2: Create WebRTC PeerConnection with Audio (Opus), Video (H264), and DataChannel
  const pc = new RTCPeerConnection({
    iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
    codecs: {
      audio: [
        new RTCRtpCodecParameters({
          mimeType: "audio/opus",
          clockRate: 48000,
          channels: 2,
        }),
      ],
      video: [
        new RTCRtpCodecParameters({
          mimeType: "video/H264",
          clockRate: 90000,
          rtcpFeedback: [
            { type: "nack" },
            { type: "nack", parameter: "pli" },
            { type: "ccm", parameter: "fir" },
          ],
          parameters:
            "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
        }),
      ],
    },
  });

  pc.addTransceiver("audio", { direction: "sendrecv" });
  pc.addTransceiver("video", { direction: "sendonly" });

  const dc = pc.createDataChannel("oai-events", { ordered: true });
  dc.stateChanged.subscribe((state) => {
    console.log("[DC] state:", state);
  });
  dc.onMessage.subscribe((msg) => {
    const text = typeof msg === "string" ? msg : Buffer.from(msg).toString("utf8");
    console.log("[DC] recv:", text.slice(0, 500));
  });

  pc.iceConnectionStateChange.subscribe((state) => {
    console.log("[ICE] state:", state);
  });
  pc.connectionStateChange.subscribe((state) => {
    console.log("[PC] state:", state);
  });

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);

  // Wait briefly for ICE gathering
  await new Promise<void>((resolve) => {
    if (pc.iceGatheringState === "complete") return resolve();
    const timer = setTimeout(resolve, 2000);
    pc.iceGatheringStateChange.subscribe((s) => {
      if (s === "complete") {
        clearTimeout(timer);
        resolve();
      }
    });
  });

  const localSdp = pc.localDescription?.sdp ?? offer.sdp;
  console.log("[3] Created local SDP offer (" + localSdp.length + " bytes)");

  // Step 3: Exchange SDP with https://chatgpt.com/realtime/sd
  const connectUrl = "https://chatgpt.com/realtime/sd";
  console.log("[4] POST", connectUrl, "(Content-Type: application/json) ...");
  const res = await fetch(connectUrl, {
    method: "POST",
    headers: {
      ...baseHeaders,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      session: {
        type: "skydive",
        computer: {
          platform: "macos",
          timing: {
            client_action_freshness: true,
          },
        },
      },
      transport: {
        type: "webrtc",
        sdp: localSdp,
      },
    }),
  });

  const contentType = res.headers.get("content-type") ?? "";
  const bodyText = await res.text();
  console.log("    status:", res.status, res.statusText, "content-type:", contentType);
  if (!res.ok) {
    console.log("    response body:", bodyText.slice(0, 1000));
    pc.close();
    return;
  }

  let answerSdp = bodyText;
  if (contentType.includes("application/json")) {
    const json = JSON.parse(bodyText);
    console.log("    JSON keys:", Object.keys(json));
    console.log("    session:", JSON.stringify(json.session));
    answerSdp = json.transport?.sdp ?? json.sdp ?? json.answer?.sdp ?? bodyText;
  }

  console.log("[5] Received remote SDP answer (" + answerSdp.length + " bytes), setting remote description...");
  console.log("    offer  m-lines:", localSdp.split(/\r?\n/).filter((l) => l.startsWith("m=")));
  console.log("    answer m-lines:", answerSdp.split(/\r?\n/).filter((l) => l.startsWith("m=")));
  await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });

  // Wait up to 10s for DataChannel open + initial messages
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 10000);
    dc.stateChanged.subscribe((s) => {
      if (s === "open") {
        console.log("[6] DataChannel OPEN! Waiting 3s for session.created...");
        setTimeout(() => {
          clearTimeout(timer);
          resolve();
        }, 3000);
      }
    });
  });

  console.log("[7] Done. Final PC state:", pc.connectionState, "ICE:", pc.iceConnectionState, "DC:", dc.readyState);
  pc.close();
}

main().catch((err) => {
  console.error("Error:", err);
  process.exit(1);
});
