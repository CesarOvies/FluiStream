using System;
using System.IO;
using System.IO.Compression;
using System.Net.Http;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace FluiStream.Desktop;

[ComVisible(true)]
[ClassInterface(ClassInterfaceType.AutoDual)]
public class NativeBridge
{
    private static readonly HttpClientHandler _handler = new()
    {
        AutomaticDecompression = System.Net.DecompressionMethods.All,
        ServerCertificateCustomValidationCallback = (sender, cert, chain, sslPolicyErrors) => true
    };

    private static readonly HttpClient _httpClient = new(_handler)
    {
        Timeout = TimeSpan.FromSeconds(60)
    };

    public string FetchText(string url)
    {
        return FetchTextAsync(url).GetAwaiter().GetResult();
    }

    public async Task<string> FetchTextAsync(string url)
    {
        if (string.IsNullOrWhiteSpace(url))
        {
            throw new ArgumentException("URL cannot be empty", nameof(url));
        }

        using var request = new HttpRequestMessage(HttpMethod.Get, url);
        request.Headers.TryAddWithoutValidation("User-Agent", "IPTVSmartersPro/3.1.5 (Linux;Android 11) VLC/3.0.20");
        request.Headers.TryAddWithoutValidation("Accept", "*/*");
        using var response = await _httpClient.SendAsync(request, HttpCompletionOption.ResponseContentRead);
        response.EnsureSuccessStatusCode();

        byte[] bytes = await response.Content.ReadAsByteArrayAsync();
        // Detecção de stream comprimido GZip (magic bytes 0x1F, 0x8B) ou URL .gz
        if ((bytes.Length >= 2 && bytes[0] == 0x1F && bytes[1] == 0x8B) || url.EndsWith(".gz", StringComparison.OrdinalIgnoreCase))
        {
            try
            {
                using var ms = new MemoryStream(bytes);
                using var gz = new GZipStream(ms, CompressionMode.Decompress);
                using var reader = new StreamReader(gz, Encoding.UTF8);
                return await reader.ReadToEndAsync();
            }
            catch
            {
                // Fallback para string padrão se não for GZip válido
            }
        }

        return Encoding.UTF8.GetString(bytes);
    }

    public string ProbeUrlStatus(string url)
    {
        return ProbeUrlStatusAsync(url).GetAwaiter().GetResult();
    }

    public async Task<string> ProbeUrlStatusAsync(string url)
    {
        if (string.IsNullOrWhiteSpace(url) || !Uri.TryCreate(url.Trim(), UriKind.Absolute, out var uri)
            || (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps))
        {
            return JsonSerializer.Serialize(new { status = 400, contentType = "", contentLength = (long?)null, error = "INVALID_URL" });
        }

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(4));
        try
        {
            HttpResponseMessage? response = null;
            try
            {
                using var headReq = new HttpRequestMessage(HttpMethod.Head, uri);
                headReq.Headers.TryAddWithoutValidation("User-Agent", "IPTVSmartersPro/3.1.5 (Linux;Android 11) VLC/3.0.20");
                headReq.Headers.TryAddWithoutValidation("Accept", "*/*");
                response = await _httpClient.SendAsync(headReq, HttpCompletionOption.ResponseHeadersRead, cts.Token);

                if (response.StatusCode == System.Net.HttpStatusCode.MethodNotAllowed
                    || response.StatusCode == System.Net.HttpStatusCode.NotImplemented)
                {
                    response.Dispose();
                    response = null;
                    using var getReq = new HttpRequestMessage(HttpMethod.Get, uri);
                    getReq.Headers.TryAddWithoutValidation("User-Agent", "IPTVSmartersPro/3.1.5 (Linux;Android 11) VLC/3.0.20");
                    getReq.Headers.TryAddWithoutValidation("Accept", "*/*");
                    response = await _httpClient.SendAsync(getReq, HttpCompletionOption.ResponseHeadersRead, cts.Token);
                }

                return JsonSerializer.Serialize(new
                {
                    status = (int)response.StatusCode,
                    contentType = response.Content.Headers.ContentType?.MediaType ?? "",
                    contentLength = response.Content.Headers.ContentLength,
                    error = ""
                });
            }
            finally
            {
                response?.Dispose();
            }
        }
        catch (Exception ex) when (ex is HttpRequestException || ex is SocketException)
        {
            bool isDns = (ex is SocketException se && se.SocketErrorCode == SocketError.HostNotFound)
                || (ex.InnerException is SocketException ise && ise.SocketErrorCode == SocketError.HostNotFound)
                || ex.Message.Contains("No such host", StringComparison.OrdinalIgnoreCase)
                || ex.Message.Contains("Name or service not known", StringComparison.OrdinalIgnoreCase);
            return JsonSerializer.Serialize(new
            {
                status = 0,
                contentType = "",
                contentLength = (long?)null,
                error = isDns ? "DNS_NOT_FOUND" : ex.Message
            });
        }
        catch (Exception ex)
        {
            return JsonSerializer.Serialize(new
            {
                status = 0,
                contentType = "",
                contentLength = (long?)null,
                error = ex.Message
            });
        }
    }
}

