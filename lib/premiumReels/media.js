// Premium Reels: small, dependency-free media helpers (image sizes, MP4 avcC, ffmpeg runner).
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";

/** Width and height of a JPEG, PNG or WebP buffer, or null. */
export function imageSize(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 32) return null;
  // PNG
  if (buffer.readUInt32BE(0) === 0x89504e47) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20), type: "png" };
  }
  // JPEG
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = buffer[offset + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      const length = buffer.readUInt16BE(offset + 2);
      const isSof = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
      if (isSof) {
        return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7), type: "jpeg" };
      }
      offset += 2 + length;
    }
    return null;
  }
  // WebP
  if (buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buffer.toString("ascii", 12, 16);
    if (chunk === "VP8 ") return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff, type: "webp" };
    if (chunk === "VP8L") {
      const bits = buffer.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, type: "webp" };
    }
    if (chunk === "VP8X") return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3), type: "webp" };
  }
  return null;
}

/** The avcC box (H.264 SPS/PPS) of an MP4 file, as hex, or "" if none. */
export async function readAvcC(filePath) {
  const handle = await fs.open(filePath, "r");
  try {
    const { size } = await handle.stat();
    // moov sits at the front (faststart) or the back; read both ends rather than the whole file.
    const span = Math.min(size, 4 * 1024 * 1024);
    const head = Buffer.alloc(span);
    await handle.read(head, 0, span, 0);
    const tail = Buffer.alloc(span);
    await handle.read(tail, 0, span, Math.max(0, size - span));
    for (const chunk of [head, tail]) {
      const at = chunk.indexOf(Buffer.from("avcC"));
      if (at >= 4) {
        const length = chunk.readUInt32BE(at - 4);
        if (length > 8 && at - 4 + length <= chunk.length) return chunk.subarray(at + 4, at - 4 + length).toString("hex");
      }
    }
    return "";
  } finally {
    await handle.close();
  }
}

/** Runs ffmpeg; resolves with stderr, rejects with its last lines. Optional stdin writer. */
export function runFfmpeg(ffmpegPath, args, { signal, feed } = {}) {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) {
      reject(new Error("FFmpeg binary is not available."));
      return;
    }
    const child = spawn(ffmpegPath, args, { stdio: [feed ? "pipe" : "ignore", "ignore", "pipe"], signal });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 200000) stderr = stderr.slice(-100000);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve({ stderr });
      else reject(new Error(`FFmpeg exited with code ${code}: ${stderr.trim().split("\n").slice(-6).join(" | ")}`));
    });
    if (feed) {
      feed(child.stdin).then(
        () => child.stdin.end(),
        (error) => {
          child.stdin.destroy();
          child.kill("SIGKILL");
          reject(error);
        },
      );
    }
  });
}

/** Writes a chunk to a stream, waiting for drain when its buffer is full. */
export function writeChunk(stream, chunk) {
  return new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    stream.once("error", onError);
    if (stream.write(chunk)) {
      stream.off("error", onError);
      resolve();
    } else {
      stream.once("drain", () => {
        stream.off("error", onError);
        resolve();
      });
    }
  });
}

export function parsePsnr(stderr) {
  const match = String(stderr).match(/PSNR[^\n]*average:(inf|[0-9.]+)/);
  if (!match) return null;
  return match[1] === "inf" ? Infinity : Number(match[1]);
}

export function parseFrameCount(stderr) {
  const matches = [...String(stderr).matchAll(/frame=\s*(\d+)/g)];
  return matches.length ? Number(matches[matches.length - 1][1]) : null;
}

export function parseDurationSeconds(stderr) {
  const match = String(stderr).match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!match) return null;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}
