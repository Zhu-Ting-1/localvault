using System;
using System.Collections.Generic;
using System.Security.Cryptography;

internal static partial class VaultHost
{
    private static Dictionary<string, object> Authenticator(Dictionary<string, object> req)
    {
        return WithDek(delegate(byte[] dek)
        {
        string entryId = GetString(req, "entryId");
        string action = GetString(req, "action");
        using (AcquireLock(LockTimeoutMs))
        {
            var payload = ReadPayloadV2Strict();
            foreach (object raw in GetArray(payload, "entries") ?? new object[0])
            {
                var entry = AsDict(raw);
                if (GetString(entry, "id") != entryId) continue;
                var secret = ParseJsonDict(DecryptSealed(dek, entry, "secret"));
                var config = secret.ContainsKey("totp") ? AsDict(secret["totp"]) : null;
                if (action == "add")
                {
                    if (config != null) throw new HostError("exists", "已有验证器，请先确认恢复方式再移除");
                    config = AsDict(req["config"]);
                    if (config == null) throw new HostError("bad-request", "缺少验证器配置");
                    secret["totp"] = config;
                }
                else if (action == "remove")
                {
                    secret.Remove("totp");
                    config = null;
                }
                else if (action != "read") throw new HostError("bad-request", "未知操作");
                var result = config == null ? new Dictionary<string, object>() : CurrentCode(config);
                if (action != "read")
                {
                    entry["secret"] = SealJson(dek, entryId, "secret", secret);
                    WritePayload(payload);
                    Audit("authenticator", action);
                }
                return result;
            }
        }
        throw new HostError("not-found", "条目不存在");
        });
    }

    private static Dictionary<string, object> CurrentCode(Dictionary<string, object> config)
    {
        int digits = GetInt(config, "digits"), period = GetInt(config, "period");
        string algorithm = GetString(config, "algorithm");
        var invalid = new HostError("bad-request", "验证器参数无效");
        if ((digits != 6 && digits != 8) || period < 15 || period > 120) throw invalid;
        byte[] key;
        try { key = Convert.FromBase64String(GetString(config, "key") ?? ""); }
        catch (FormatException) { throw invalid; }
        try
        {
            if (key.Length < 10 || key.Length > 128) throw invalid;
            HMAC mac;
            switch (algorithm)
            {
                case "SHA1": mac = new HMACSHA1(key); break;
                case "SHA256": mac = new HMACSHA256(key); break;
                case "SHA512": mac = new HMACSHA512(key); break;
                default: throw invalid;
            }
            using (mac)
            {
                long seconds = (DateTime.UtcNow.Ticks - 621355968000000000L) / TimeSpan.TicksPerSecond;
                long counter = seconds / period;
                byte[] message = BitConverter.GetBytes(counter);
                if (BitConverter.IsLittleEndian) Array.Reverse(message);
                byte[] hash = mac.ComputeHash(message);
                int offset = hash[hash.Length - 1] & 15;
                int value = ((hash[offset] & 127) << 24) | (hash[offset+1] << 16) | (hash[offset+2] << 8) | hash[offset+3];
                return new Dictionary<string, object> {
                    { "code", (value % (digits == 6 ? 1000000 : 100000000)).ToString("D" + digits) },
                    { "expires", (counter + 1) * period * 1000 }, { "period", period }
                };
            }
        }
        finally { Array.Clear(key, 0, key.Length); }
    }
}
