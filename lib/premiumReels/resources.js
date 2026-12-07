// Measures what one render costs inside the function: wall time, CPU used by this process and by
// the ffmpeg children it waited for, and peak memory. Linux /proc values are used where they exist
// (Vercel); elsewhere those fields are null rather than guessed.
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

const CLOCK_TICKS_PER_SECOND = 100;
let warm = false;

async function readProc(file) {
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    return null;
  }
}

/** Children's CPU (cutime + cstime) from /proc/self/stat, in milliseconds. */
export function parseChildCpuMs(stat) {
  if (!stat) return null;
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  // fields[0] is field 3 (state); cutime and cstime are fields 16 and 17
  const cutime = Number(fields[13]);
  const cstime = Number(fields[14]);
  if (!Number.isFinite(cutime) || !Number.isFinite(cstime)) return null;
  return Math.round(((cutime + cstime) * 1000) / CLOCK_TICKS_PER_SECOND);
}

/** Used memory of the whole function instance (MemTotal − MemAvailable), in MB. */
export function parseUsedMemoryMb(meminfo) {
  if (!meminfo) return null;
  const read = (name) => Number((meminfo.match(new RegExp(`^${name}:\\s+(\\d+)`, "m")) || [])[1]);
  const total = read("MemTotal");
  const available = read("MemAvailable");
  if (!Number.isFinite(total) || !Number.isFinite(available)) return null;
  return Math.round((total - available) / 1024);
}

export async function startResourceProbe({ sampleMs = 250 } = {}) {
  const coldStart = !warm;
  warm = true;
  const started = Date.now();
  const cpuStart = process.cpuUsage();
  const childStart = parseChildCpuMs(await readProc("/proc/self/stat"));
  const memStart = parseUsedMemoryMb(await readProc("/proc/meminfo"));
  let peakUsedMb = memStart;
  let sampling = false;
  const timer = setInterval(async () => {
    if (sampling) return;
    sampling = true;
    const used = parseUsedMemoryMb(await readProc("/proc/meminfo"));
    if (used != null && (peakUsedMb == null || used > peakUsedMb)) peakUsedMb = used;
    sampling = false;
  }, sampleMs);
  timer.unref?.();

  return {
    async finish() {
      clearInterval(timer);
      const wallMs = Date.now() - started;
      const cpu = process.cpuUsage(cpuStart);
      const childEnd = parseChildCpuMs(await readProc("/proc/self/stat"));
      const childCpuMs = childStart != null && childEnd != null ? childEnd - childStart : null;
      const processCpuMs = Math.round((cpu.user + cpu.system) / 1000);
      const totalCpuMs = processCpuMs + (childCpuMs || 0);
      return {
        wallMs,
        processCpuMs,
        ffmpegCpuMs: childCpuMs,
        totalCpuMs,
        averageCoresBusy: wallMs ? Math.round((totalCpuMs / wallMs) * 100) / 100 : null,
        vcpus: typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length,
        nodePeakRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
        instanceMemoryStartMb: memStart,
        instanceMemoryPeakMb: peakUsedMb,
        memoryLimitMb: Number(process.env.AWS_LAMBDA_FUNCTION_MEMORY_SIZE) || null,
        region: process.env.VERCEL_REGION || null,
        coldStart,
      };
    },
  };
}

/** Confirms the working folder is gone and counts any premium working folders left in tmp. */
export async function checkTempCleanup(workDir, tmpRoot = os.tmpdir()) {
  let workDirRemoved = false;
  try {
    await fs.access(workDir);
  } catch {
    workDirRemoved = true;
  }
  let leftoverWorkDirs = null;
  try {
    leftoverWorkDirs = (await fs.readdir(tmpRoot)).filter((name) => name.startsWith("premium-reel-")).length;
  } catch {
    leftoverWorkDirs = null;
  }
  return { workDirRemoved, leftoverWorkDirs, tmpRoot: path.resolve(tmpRoot) };
}
