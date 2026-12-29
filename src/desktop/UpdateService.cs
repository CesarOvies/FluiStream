using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace FluiStream.Desktop;

public static class UpdateService
{
    private static readonly Lazy<HttpClient> LazyClient = new(() =>
    {
        var client = new HttpClient();
        client.DefaultRequestHeaders.UserAgent.Add(new ProductInfoHeaderValue("FluiStream", "1.1"));
        client.DefaultRequestHeaders.Accept.Add(new MediaTypeWithQualityHeaderValue("application/vnd.github.v3+json"));
        client.Timeout = TimeSpan.FromSeconds(15);
        return client;
    });

    private static readonly ConcurrentDictionary<string, (string SumsUrl, string AssetName)> PendingChecksums =
        new(StringComparer.OrdinalIgnoreCase);

    private static readonly ConcurrentDictionary<string, string> VerifiedFileHashes =
        new(StringComparer.OrdinalIgnoreCase);

    private static readonly ConcurrentDictionary<string, bool> WebPatchUrls =
        new(StringComparer.OrdinalIgnoreCase);

    public static string GetHostVersion()
    {
        return Assembly.GetExecutingAssembly().GetName().Version?.ToString(3) ?? "1.2.0";
    }

    public static string GetWebOverrideDirectory()
    {
        string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string root = !string.IsNullOrEmpty(localAppData)
            ? localAppData
            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".local", "share");
        return Path.Combine(root, "FluiStream", "web-override");
    }

    public static string? ReadWebVersionFromFolder(string? webDir)
    {
        if (string.IsNullOrEmpty(webDir)) return null;
        try
        {
            string versionFile = Path.Combine(webDir, "js", "version.js");
            if (!File.Exists(versionFile)) return null;
            string content = File.ReadAllText(versionFile, Encoding.UTF8);
            var match = Regex.Match(content, @"export\s+const\s+APP_VERSION\s*=\s*['""]([^'""]+)['""]");
            if (!match.Success) return null;
            string candidate = match.Groups[1].Value.Trim().TrimStart('v', 'V');
            return TryParseCleanVersion(candidate, out _) ? candidate : null;
        }
        catch
        {
            return null;
        }
    }

    public static string GetEffectiveWebFolder(string? fallbackBundledWebDir = null)
    {
        string baseDir = AppContext.BaseDirectory;
        string bundledWebDir;
        if (!string.IsNullOrEmpty(fallbackBundledWebDir) && Directory.Exists(fallbackBundledWebDir))
        {
            bundledWebDir = fallbackBundledWebDir;
        }
        else
        {
            string[] candidates =
            [
                Path.Combine(baseDir, "web"),
                Path.GetFullPath(Path.Combine(baseDir, "..", "Resources", "web")),
                Path.GetFullPath(Path.Combine(baseDir, "..", "..", "..", "web")),
                Path.GetFullPath(Path.Combine(baseDir, "..", "..", "..", "..", "web"))
            ];
            bundledWebDir = Array.Find(candidates, Directory.Exists) ?? candidates[0];
        }

        string overrideDir = GetWebOverrideDirectory();
        if (Directory.Exists(overrideDir))
        {
            string? overrideVer = ReadWebVersionFromFolder(overrideDir);
            bool hasIndex = File.Exists(Path.Combine(overrideDir, "index.html"));
            string hostVer = GetHostVersion();
            string? bundledVer = ReadWebVersionFromFolder(bundledWebDir);

            bool isValidAndNewer = hasIndex
                && !string.IsNullOrEmpty(overrideVer)
                && IsNewerVersion(overrideVer, hostVer)
                && (bundledVer is null || IsNewerVersion(overrideVer, bundledVer));

            if (isValidAndNewer)
            {
                return overrideDir;
            }

            try
            {
                Directory.Delete(overrideDir, recursive: true);
            }
            catch
            {
                // Best-effort cleanup of obsolete web override
            }
        }

        return bundledWebDir;
    }

    public static string GetEffectiveAppVersion()
    {
        string hostVer = GetHostVersion();
        string? webVer = ReadWebVersionFromFolder(GetEffectiveWebFolder());
        if (!string.IsNullOrEmpty(webVer) && IsNewerVersion(webVer, hostVer))
        {
            return webVer;
        }
        return hostVer;
    }

    public static bool CanUseWebPatch(string? minHostVersion, string? currentHostVersion)
    {
        return TryParseCleanVersion(minHostVersion, out _)
            && TryParseCleanVersion(currentHostVersion, out _)
            && !IsNewerVersion(minHostVersion, currentHostVersion);
    }

    public static bool IsWebPatchUrl(string? url)
    {
        if (string.IsNullOrWhiteSpace(url)) return false;
        return WebPatchUrls.ContainsKey(url)
            || url.Split('?')[0].EndsWith("-web-patch.zip", StringComparison.OrdinalIgnoreCase);
    }

    public static string GetCurrentRuntimeIdentifier()
    {
        if (OperatingSystem.IsWindows())
            return "win-x64";
        if (OperatingSystem.IsLinux())
            return RuntimeInformation.ProcessArchitecture == Architecture.Arm64 ? "linux-arm64" : "linux-x64";
        if (OperatingSystem.IsMacOS())
            return "osx-arm64";
        return "win-x64";
    }

    public static bool TryParseCleanVersion(string? raw, out Version? version)
    {
        version = null;
        if (string.IsNullOrWhiteSpace(raw)) return false;
        string clean = raw.Trim().TrimStart('v', 'V');
        int dashIdx = clean.IndexOfAny(['-', '+']);
        if (dashIdx >= 0) clean = clean[..dashIdx];
        string[] parts = clean.Split('.');
        if (parts.Length == 1 && int.TryParse(parts[0], out int major)) clean = $"{major}.0";
        return Version.TryParse(clean, out version);
    }

    public static bool IsNewerVersion(string? latestTag, string? currentVer)
    {
        if (TryParseCleanVersion(latestTag, out var latest) &&
            TryParseCleanVersion(currentVer, out var current) &&
            latest is not null && current is not null)
        {
            return latest > current;
        }
        return false;
    }

    public static async Task<(bool Available, string? NewVersion, string? DownloadUrl, string? ReleaseNotes)> CheckForUpdatesAsync(CancellationToken ct = default)
    {
        try
        {
            string url = "https://api.github.com/repos/CesarOvies/FluiStream/releases/latest";
            using var response = await LazyClient.Value.GetAsync(url, ct);
            if (!response.IsSuccessStatusCode) return (false, null, null, null);

            await using var stream = await response.Content.ReadAsStreamAsync(ct);
            using var doc = await JsonDocument.ParseAsync(stream, cancellationToken: ct);
            var root = doc.RootElement;

            string? tagName = root.GetProperty("tag_name").GetString();
            string? body = root.TryGetProperty("body", out var b) ? b.GetString() : null;
            string currentVer = GetEffectiveAppVersion();

            if (IsNewerVersion(tagName, currentVer))
            {
                string targetRid = GetCurrentRuntimeIdentifier();
                string? dmgDownloadUrl = null;
                string? dmgAssetName = null;
                string? zipDownloadUrl = null;
                string? zipAssetName = null;
                string? tarDownloadUrl = null;
                string? tarAssetName = null;
                string? sha256SumsUrl = null;
                string? webPatchUrl = null;
                string? webPatchAssetName = null;
                string? webManifestUrl = null;

                if (root.TryGetProperty("assets", out var assets) && assets.GetArrayLength() > 0)
                {
                    foreach (var asset in assets.EnumerateArray())
                    {
                        string? name = asset.GetProperty("name").GetString();
                        string? browserUrl = asset.GetProperty("browser_download_url").GetString();
                        if (string.IsNullOrEmpty(name) || string.IsNullOrEmpty(browserUrl)) continue;

                        if (name.Equals("SHA256SUMS.txt", StringComparison.OrdinalIgnoreCase))
                        {
                            sha256SumsUrl = browserUrl;
                        }
                        else if (name.Equals("web-manifest.json", StringComparison.OrdinalIgnoreCase))
                        {
                            webManifestUrl = browserUrl;
                        }
                        else if (name.EndsWith("-web-patch.zip", StringComparison.OrdinalIgnoreCase))
                        {
                            webPatchUrl = browserUrl;
                            webPatchAssetName = name;
                        }
                        else if (OperatingSystem.IsMacOS() && name.EndsWith(".dmg", StringComparison.OrdinalIgnoreCase))
                        {
                            if (dmgDownloadUrl is null || name.Contains("macOS", StringComparison.OrdinalIgnoreCase))
                            {
                                dmgDownloadUrl = browserUrl;
                                dmgAssetName = name;
                            }
                        }
                        else if (name.Contains(targetRid, StringComparison.OrdinalIgnoreCase))
                        {
                            if (name.EndsWith(".zip", StringComparison.OrdinalIgnoreCase) && zipDownloadUrl is null)
                            {
                                zipDownloadUrl = browserUrl;
                                zipAssetName = name;
                            }
                            else if (!OperatingSystem.IsWindows() &&
                                     name.EndsWith(".tar.gz", StringComparison.OrdinalIgnoreCase) &&
                                     tarDownloadUrl is null)
                            {
                                tarDownloadUrl = browserUrl;
                                tarAssetName = name;
                            }
                        }
                    }
                }

                if (!string.IsNullOrEmpty(webPatchUrl) &&
                    !string.IsNullOrEmpty(webPatchAssetName) &&
                    !string.IsNullOrEmpty(webManifestUrl) &&
                    !string.IsNullOrEmpty(sha256SumsUrl))
                {
                    try
                    {
                        using var manifestResponse = await LazyClient.Value.GetAsync(webManifestUrl, ct);
                        if (manifestResponse.IsSuccessStatusCode)
                        {
                            await using var manifestStream = await manifestResponse.Content.ReadAsStreamAsync(ct);
                            using var manifestDoc = await JsonDocument.ParseAsync(manifestStream, cancellationToken: ct);
                            string? minHostVersion = manifestDoc.RootElement.TryGetProperty("minHostVersion", out var mh)
                                ? mh.GetString()
                                : null;
                            if (CanUseWebPatch(minHostVersion, GetHostVersion()))
                            {
                                WebPatchUrls[webPatchUrl] = true;
                                PendingChecksums[webPatchUrl] = (sha256SumsUrl, webPatchAssetName);
                                return (true, tagName, webPatchUrl, body);
                            }
                        }
                    }
                    catch
                    {
                        // Fallback to full binary update when web manifest check fails
                    }
                }

                string? downloadUrl = OperatingSystem.IsMacOS()
                    ? (dmgDownloadUrl ?? zipDownloadUrl ?? tarDownloadUrl)
                    : (zipDownloadUrl ?? tarDownloadUrl);
                string? assetName = OperatingSystem.IsMacOS()
                    ? (dmgAssetName ?? zipAssetName ?? tarAssetName)
                    : (zipAssetName ?? tarAssetName);

                if (!string.IsNullOrEmpty(downloadUrl) &&
                    !string.IsNullOrEmpty(assetName) &&
                    !string.IsNullOrEmpty(sha256SumsUrl))
                {
                    PendingChecksums[downloadUrl] = (sha256SumsUrl, assetName);
                }

                return (true, tagName, downloadUrl, body);
            }
        }
        catch
        {
            // Verificação silenciosa em segundo plano
        }

        return (false, null, null, null);
    }

    public static string? ParseSha256FromSums(string sumsContent, string assetName)
    {
        if (string.IsNullOrWhiteSpace(sumsContent) || string.IsNullOrWhiteSpace(assetName))
            return null;

        string targetName = Path.GetFileName(assetName);
        foreach (string rawLine in sumsContent.Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries))
        {
            string line = rawLine.Trim().TrimStart('\uFEFF');
            if (string.IsNullOrEmpty(line) || line.StartsWith('#')) continue;

            string[] parts = line.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length < 2) continue;

            string hash = parts[0].Trim();
            string file = Path.GetFileName(parts[^1].Trim().TrimStart('*'));
            if (file.Equals(targetName, StringComparison.OrdinalIgnoreCase) && hash.Length == 64)
            {
                return hash;
            }
        }

        return null;
    }

    public static async Task<string> ComputeFileSha256Async(string filePath, CancellationToken ct = default)
    {
        using var sha256 = SHA256.Create();
        await using var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, true);
        byte[] hash = await sha256.ComputeHashAsync(fs, ct);
        return Convert.ToHexString(hash).ToLowerInvariant();
    }

    public static string ComputeFileSha256(string filePath)
    {
        using var sha256 = SHA256.Create();
        using var fs = File.OpenRead(filePath);
        byte[] hash = sha256.ComputeHash(fs);
        return Convert.ToHexString(hash).ToLowerInvariant();
    }

    public static async Task VerifyFileSha256Async(string filePath, string expectedSha256, CancellationToken ct = default)
    {
        string actual = await ComputeFileSha256Async(filePath, ct);
        if (!string.Equals(actual, expectedSha256.Trim(), StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidDataException(
                $"{LocalizationService.Get("UpdateHashMismatch")} (Expected: {expectedSha256.ToLowerInvariant()}, Actual: {actual})");
        }
    }

    public static async Task VerifyFileWithSumsUrlAsync(
        string filePath,
        string sha256SumsUrl,
        string assetName,
        CancellationToken ct = default)
    {
        using var sumsResponse = await LazyClient.Value.GetAsync(sha256SumsUrl, ct);
        if (!sumsResponse.IsSuccessStatusCode)
        {
            throw new InvalidOperationException(
                $"{LocalizationService.Get("UpdateHashFetchError")} (HTTP {(int)sumsResponse.StatusCode})");
        }

        string sumsContent = await sumsResponse.Content.ReadAsStringAsync(ct);
        string? expectedHash = ParseSha256FromSums(sumsContent, assetName);
        if (string.IsNullOrEmpty(expectedHash))
        {
            throw new InvalidDataException($"{LocalizationService.Get("UpdateHashMissing")} ({assetName})");
        }

        await VerifyFileSha256Async(filePath, expectedHash, ct);
        VerifiedFileHashes[Path.GetFullPath(filePath)] = expectedHash;
    }

    public static async Task DownloadUpdateAsync(
        string downloadUrl,
        string destinationFilePath,
        IProgress<int>? progress = null,
        CancellationToken ct = default)
    {
        using HttpResponseMessage response = await LazyClient.Value.GetAsync(downloadUrl, HttpCompletionOption.ResponseHeadersRead, ct);
        response.EnsureSuccessStatusCode();

        long? totalBytes = response.Content.Headers.ContentLength;
        string? dir = Path.GetDirectoryName(destinationFilePath);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);

        await using (Stream source = await response.Content.ReadAsStreamAsync(ct))
        await using (FileStream dest = new(destinationFilePath, FileMode.Create, FileAccess.Write, FileShare.None, 81920, true))
        {
            byte[] buffer = new byte[81920];
            long totalRead = 0;
            int read;
            while ((read = await source.ReadAsync(buffer, ct)) > 0)
            {
                await dest.WriteAsync(buffer.AsMemory(0, read), ct);
                totalRead += read;
                if (totalBytes > 0)
                {
                    progress?.Report(Math.Clamp((int)Math.Round((double)totalRead / totalBytes.Value * 100), 0, 100));
                }
            }
        }

        if (PendingChecksums.TryGetValue(downloadUrl, out var checksumInfo))
        {
            try
            {
                await VerifyFileWithSumsUrlAsync(destinationFilePath, checksumInfo.SumsUrl, checksumInfo.AssetName, ct);
            }
            catch
            {
                try { if (File.Exists(destinationFilePath)) File.Delete(destinationFilePath); } catch { }
                throw;
            }
        }
    }

    public static void CleanupOldUpdateArtifacts()
    {
        try
        {
            string? targetExe = Environment.ProcessPath;
            if (string.IsNullOrEmpty(targetExe)) return;
            string oldExe = targetExe + ".old";
            if (File.Exists(oldExe))
            {
                File.Delete(oldExe);
            }
        }
        catch
        {
            // Best-effort cleanup of previous atomic update backup
        }
    }

    public static string ApplyWebPatch(string zipFilePath, string? expectedSha256 = null)
    {
        string fullArchivePath = Path.GetFullPath(zipFilePath);
        string? hashToVerify = !string.IsNullOrWhiteSpace(expectedSha256)
            ? expectedSha256.Trim()
            : (VerifiedFileHashes.TryGetValue(fullArchivePath, out var recordedHash) ? recordedHash : null);

        if (!string.IsNullOrEmpty(hashToVerify))
        {
            string actual = ComputeFileSha256(fullArchivePath);
            if (!string.Equals(actual, hashToVerify, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidDataException(
                    $"{LocalizationService.Get("UpdateHashMismatch")} (Expected: {hashToVerify.ToLowerInvariant()}, Actual: {actual})");
            }
        }

        string overrideDir = GetWebOverrideDirectory();
        string parentDir = Path.GetDirectoryName(overrideDir)!;
        Directory.CreateDirectory(parentDir);

        string stagingDir = overrideDir + ".staging_" + Guid.NewGuid().ToString("N");
        string backupDir = overrideDir + ".bak_" + Guid.NewGuid().ToString("N");
        bool movedExisting = false;

        try
        {
            Directory.CreateDirectory(stagingDir);
            ZipFile.ExtractToDirectory(fullArchivePath, stagingDir, overwriteFiles: true);

            string payloadDir;
            if (File.Exists(Path.Combine(stagingDir, "index.html")))
            {
                payloadDir = stagingDir;
            }
            else if (File.Exists(Path.Combine(stagingDir, "web", "index.html")))
            {
                payloadDir = Path.Combine(stagingDir, "web");
            }
            else
            {
                throw new InvalidDataException(LocalizationService.Get("UpdateWebPatchInvalid"));
            }

            if (!File.Exists(Path.Combine(payloadDir, "index.html")) ||
                !File.Exists(Path.Combine(payloadDir, "js", "version.js")) ||
                ReadWebVersionFromFolder(payloadDir) is null)
            {
                throw new InvalidDataException(LocalizationService.Get("UpdateWebPatchInvalid"));
            }

            if (Directory.Exists(overrideDir))
            {
                Directory.Move(overrideDir, backupDir);
                movedExisting = true;
            }

            try
            {
                Directory.Move(payloadDir, overrideDir);
            }
            catch
            {
                if (movedExisting && Directory.Exists(backupDir) && !Directory.Exists(overrideDir))
                {
                    try { Directory.Move(backupDir, overrideDir); } catch { }
                }
                throw;
            }
        }
        finally
        {
            try { if (Directory.Exists(backupDir)) Directory.Delete(backupDir, recursive: true); } catch { }
            try { if (Directory.Exists(stagingDir)) Directory.Delete(stagingDir, recursive: true); } catch { }
        }

        return overrideDir;
    }

    public static void ApplyUpdateAndRestart(string zipFilePath, string? expectedSha256 = null)
    {
        string fullArchivePath = Path.GetFullPath(zipFilePath);
        string? hashToVerify = !string.IsNullOrWhiteSpace(expectedSha256)
            ? expectedSha256.Trim()
            : (VerifiedFileHashes.TryGetValue(fullArchivePath, out var recordedHash) ? recordedHash : null);

        if (!string.IsNullOrEmpty(hashToVerify))
        {
            string actual = ComputeFileSha256(fullArchivePath);
            if (!string.Equals(actual, hashToVerify, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidDataException(
                    $"{LocalizationService.Get("UpdateHashMismatch")} (Expected: {hashToVerify.ToLowerInvariant()}, Actual: {actual})");
            }
        }

        string targetExe = Environment.ProcessPath ?? throw new InvalidOperationException();
        string targetDir = Path.GetDirectoryName(targetExe)!;
        string tempRoot = Path.Combine(Path.GetTempPath(), "FluiStream_Update", Guid.NewGuid().ToString("N"));
        string extractDir = Path.Combine(tempRoot, "extracted");
        Directory.CreateDirectory(extractDir);

        ZipFile.ExtractToDirectory(fullArchivePath, extractDir, overwriteFiles: true);

        int currentPid = Environment.ProcessId;

        if (OperatingSystem.IsWindows())
        {
            string exeName = Path.GetFileName(targetExe);
            string psExtract = extractDir.Replace("'", "''");
            string psTargetDir = targetDir.Replace("'", "''");
            string psTargetExe = targetExe.Replace("'", "''");
            string psTempRoot = tempRoot.Replace("'", "''");
            string psExeName = exeName.Replace("'", "''");

            string scriptPath = Path.Combine(tempRoot, "apply-update.ps1");
            string psScript = $$"""
                $ErrorActionPreference = 'Stop'
                $extractDir = '{{psExtract}}'
                $targetDir = '{{psTargetDir}}'
                $targetExe = '{{psTargetExe}}'
                $tempRoot = '{{psTempRoot}}'
                $exeName = '{{psExeName}}'
                $oldExe = "$targetExe.old"
                $srcExe = Join-Path $extractDir $exeName

                # Wait up to 30s for old process to exit (250ms poll)
                for ($w = 0; $w -lt 120; $w++) {
                    if (-not (Get-Process -Id {{currentPid}} -ErrorAction SilentlyContinue)) {
                        break
                    }
                    Start-Sleep -Milliseconds 250
                }
                Start-Sleep -Milliseconds 500

                # Atomically replace target exe (up to 30 attempts x 500ms = 15s)
                $exeUpdated = $false
                if (Test-Path -LiteralPath $srcExe) {
                    $expectedLen = (Get-Item -LiteralPath $srcExe).Length
                    for ($i = 0; $i -lt 30; $i++) {
                        $copied = $false
                        try {
                            Copy-Item -LiteralPath $srcExe -Destination $targetExe -Force -ErrorAction Stop
                            $copied = $true
                        } catch {
                            try {
                                Remove-Item -LiteralPath $oldExe -Force -ErrorAction SilentlyContinue
                                if (Test-Path -LiteralPath $targetExe) {
                                    Move-Item -LiteralPath $targetExe -Destination $oldExe -Force -ErrorAction Stop
                                }
                                Copy-Item -LiteralPath $srcExe -Destination $targetExe -Force -ErrorAction Stop
                                $copied = $true
                            } catch {
                                $copied = $false
                            }
                        }
                        if ($copied -and (Test-Path -LiteralPath $targetExe) -and ((Get-Item -LiteralPath $targetExe).Length -eq $expectedLen)) {
                            $exeUpdated = $true
                            break
                        }
                        Start-Sleep -Milliseconds 500
                    }
                }

                # Sync remaining extracted items (web/, libvlc/, etc.), excluding already-updated top-level exe
                $items = Get-ChildItem -LiteralPath $extractDir -Force | Where-Object { $_.Name -ine $exeName }
                for ($j = 0; $j -lt 10; $j++) {
                    try {
                        foreach ($item in $items) {
                            Copy-Item -LiteralPath $item.FullName -Destination $targetDir -Recurse -Force -ErrorAction Stop
                        }
                        break
                    } catch {
                        Start-Sleep -Milliseconds 400
                    }
                }

                Remove-Item -LiteralPath $oldExe -Force -ErrorAction SilentlyContinue
                Start-Process -FilePath $targetExe -WorkingDirectory $targetDir
                Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
                """;

            File.WriteAllText(scriptPath, psScript, new UTF8Encoding(false));

            var psi = new ProcessStartInfo
            {
                FileName = "powershell.exe",
                Arguments = $"-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"{scriptPath}\"",
                UseShellExecute = false,
                CreateNoWindow = true
            };
            Process.Start(psi);
        }
        else
        {
            string shScript =
                $"while kill -0 {currentPid} 2>/dev/null; do sleep 0.2; done; " +
                $"cp -rf \"{extractDir}/.\" \"{targetDir}/\" && " +
                $"chmod +x \"{targetExe}\" && " +
                $"nohup \"{targetExe}\" >/dev/null 2>&1 & " +
                $"rm -rf \"{tempRoot}\"";

            var psi = new ProcessStartInfo
            {
                FileName = "/bin/sh",
                Arguments = $"-c '{shScript.Replace("'", "'\\''")}'",
                UseShellExecute = false,
                CreateNoWindow = true
            };
            Process.Start(psi);
        }

        Environment.Exit(0);
    }
}
