param(
    [int]$Port = 3456
)

$ErrorActionPreference = "Stop"
$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path

# Se Node.js estiver instalado, usa server.js diretamente
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if ($nodeCmd) {
    Write-Host "Iniciando PERFIL ONLINE via Node.js na porta $Port..." -ForegroundColor Cyan
    $env:PORT = $Port
    & node (Join-Path $RootDir "server.js")
    exit $LASTEXITCODE
}

Write-Host "Node.js nao detectado. Iniciando servidor nativo .NET em tempo real na porta $Port..." -ForegroundColor Cyan

$csharpSource = @'
using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace PerfilOnlineServer
{
    public class SseClient
    {
        public HttpListenerResponse Response;
        public string PlayerId;
        public object WriteLock = new object();
        public volatile bool Closed;
    }

    public class RoomState
    {
        public object SyncRoot = new object();
        public string Code;
        public string DeckId;
        public string DeckName;
        public List<Dictionary<string, object>> DeckCards = new List<Dictionary<string, object>>();
        public List<string> DeckOrder = new List<string>();
        public string HostId;
        public string MediatorId;
        public Dictionary<string, object> Settings = new Dictionary<string, object>();
        public List<Dictionary<string, object>> Players = new List<Dictionary<string, object>>();
        public Dictionary<string, object> CurrentCard;
        public List<int> RevealedClues = new List<int>();
        public string RoundStatus = "waiting";
        public Dictionary<string, object> RoundWinner;
        public List<Dictionary<string, object>> Guesses = new List<Dictionary<string, object>>();
        public int RoundNumber = 0;
        public List<Dictionary<string, object>> History = new List<Dictionary<string, object>>();
        public List<SseClient> Clients = new List<SseClient>();
    }

    public class Server
    {
        private readonly string _rootDir;
        private readonly string _publicDir;
        private readonly string _decksFile;
        private readonly int _port;
        private readonly object _decksLock = new object();
        private readonly ConcurrentDictionary<string, RoomState> _rooms = new ConcurrentDictionary<string, RoomState>();
        private readonly Random _rng = new Random();
        private readonly object _rngLock = new object();

        private static readonly string[] PlayerColors = new string[]
        {
            "#E63946", "#10B981", "#F59E0B", "#8B5CF6",
            "#3B82F6", "#EC4899", "#14B8A6", "#F97316"
        };

        private static readonly Dictionary<string, string> MimeTypes = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            { ".html", "text/html; charset=utf-8" },
            { ".css", "text/css; charset=utf-8" },
            { ".js", "application/javascript; charset=utf-8" },
            { ".json", "application/json; charset=utf-8" },
            { ".svg", "image/svg+xml" },
            { ".png", "image/png" },
            { ".ico", "image/x-icon" },
            { ".webp", "image/webp" }
        };

        public Server(string rootDir, int port)
        {
            _rootDir = rootDir;
            _publicDir = Path.Combine(rootDir, "public");
            string dataDir = Path.Combine(rootDir, "data");
            if (!Directory.Exists(dataDir)) Directory.CreateDirectory(dataDir);
            _decksFile = Path.Combine(dataDir, "decks.json");
            if (!File.Exists(_decksFile)) File.WriteAllText(_decksFile, "[]", Encoding.UTF8);
            _port = port;
        }

        private JavaScriptSerializer CreateSerializer()
        {
            JavaScriptSerializer ser = new JavaScriptSerializer();
            ser.MaxJsonLength = 50 * 1024 * 1024;
            return ser;
        }

        private List<Dictionary<string, object>> ReadDecks()
        {
            lock (_decksLock)
            {
                try
                {
                    string raw = File.ReadAllText(_decksFile, Encoding.UTF8);
                    object parsed = CreateSerializer().DeserializeObject(raw);
                    return ToListOfDict(parsed);
                }
                catch
                {
                    return new List<Dictionary<string, object>>();
                }
            }
        }

        private void WriteDecks(List<Dictionary<string, object>> decks)
        {
            lock (_decksLock)
            {
                string json = CreateSerializer().Serialize(decks);
                File.WriteAllText(_decksFile, json, Encoding.UTF8);
            }
        }

        private static List<Dictionary<string, object>> ToListOfDict(object obj)
        {
            var list = new List<Dictionary<string, object>>();
            if (obj == null) return list;
            var arr = obj as IEnumerable;
            if (arr == null) return list;
            foreach (object item in arr)
            {
                var d = item as Dictionary<string, object>;
                if (d != null) list.Add(d);
            }
            return list;
        }

        private static List<string> ToStringList(object obj)
        {
            var list = new List<string>();
            if (obj == null) return list;
            var arr = obj as IEnumerable;
            if (arr == null || obj is string) return list;
            foreach (object item in arr)
            {
                if (item != null) list.Add(item.ToString());
            }
            return list;
        }

        private static string GetStr(Dictionary<string, object> d, string key, string fallback)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return fallback;
            return d[key].ToString();
        }

        private static bool GetBool(Dictionary<string, object> d, string key, bool fallback)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return fallback;
            bool b;
            if (d[key] is bool) return (bool)d[key];
            if (bool.TryParse(d[key].ToString(), out b)) return b;
            return fallback;
        }

        private string GenerateId(string prefix)
        {
            return prefix + "_" + Guid.NewGuid().ToString("N").Substring(0, 8);
        }

        private string GenerateRoomCode()
        {
            const string chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
            lock (_rngLock)
            {
                for (int attempt = 0; attempt < 50; attempt++)
                {
                    char[] buf = new char[5];
                    for (int i = 0; i < 5; i++) buf[i] = chars[_rng.Next(chars.Length)];
                    string code = new string(buf);
                    if (!_rooms.ContainsKey(code)) return code;
                }
            }
            return Guid.NewGuid().ToString("N").Substring(0, 5).ToUpperInvariant();
        }

        private List<string> ShuffleIds(List<Dictionary<string, object>> cards)
        {
            var ids = cards.Select(c => GetStr(c, "id", "")).ToList();
            lock (_rngLock)
            {
                for (int i = ids.Count - 1; i > 0; i--)
                {
                    int j = _rng.Next(i + 1);
                    string tmp = ids[i];
                    ids[i] = ids[j];
                    ids[j] = tmp;
                }
            }
            return ids;
        }

        private static string NormalizeText(string input)
        {
            if (string.IsNullOrWhiteSpace(input)) return "";
            string normalized = input.Normalize(NormalizationForm.FormD);
            var sb = new StringBuilder();
            for (int i = 0; i < normalized.Length; i++)
            {
                char ch = normalized[i];
                UnicodeCategory uc = CharUnicodeInfo.GetUnicodeCategory(ch);
                if (uc != UnicodeCategory.NonSpacingMark)
                {
                    if (char.IsLetterOrDigit(ch)) sb.Append(char.ToLowerInvariant(ch));
                    else sb.Append(' ');
                }
            }
            return Regex.Replace(sb.ToString(), @"\s+", " ").Trim();
        }

        private static bool MatchesAnswer(string guessText, Dictionary<string, object> card)
        {
            string g = NormalizeText(guessText);
            if (string.IsNullOrEmpty(g)) return false;
            string ans = NormalizeText(GetStr(card, "answer", ""));
            if (g == ans) return true;
            var aliases = ToStringList(card.ContainsKey("aliases") ? card["aliases"] : null);
            foreach (string al in aliases)
            {
                if (g == NormalizeText(al)) return true;
            }
            return false;
        }

        private Dictionary<string, object> SanitizeRoomForPlayer(RoomState room, string playerId)
        {
            bool isMediator = room.MediatorId == playerId;
            bool isRevealed = room.RoundStatus == "revealed";
            Dictionary<string, object> cardPayload = null;

            if (room.CurrentCard != null)
            {
                var clues = ToStringList(room.CurrentCard.ContainsKey("clues") ? room.CurrentCard["clues"] : null);
                var revealedTexts = new Dictionary<string, object>();
                foreach (int idx in room.RevealedClues)
                {
                    if (idx >= 0 && idx < clues.Count)
                    {
                        revealedTexts[idx.ToString()] = clues[idx];
                    }
                }
                cardPayload = new Dictionary<string, object>();
                cardPayload["id"] = GetStr(room.CurrentCard, "id", "");
                cardPayload["category"] = GetStr(room.CurrentCard, "category", "Coisa");
                cardPayload["revealedTexts"] = revealedTexts;
                cardPayload["totalClues"] = clues.Count;
                if (isMediator || isRevealed)
                {
                    cardPayload["answer"] = GetStr(room.CurrentCard, "answer", "");
                    cardPayload["aliases"] = ToStringList(room.CurrentCard.ContainsKey("aliases") ? room.CurrentCard["aliases"] : null);
                    cardPayload["clues"] = clues;
                }
                else
                {
                    cardPayload["answer"] = null;
                    cardPayload["clues"] = null;
                }
            }

            int guessSkip = Math.Max(0, room.Guesses.Count - 40);
            int histSkip = Math.Max(0, room.History.Count - 20);

            var res = new Dictionary<string, object>();
            res["code"] = room.Code;
            res["deckId"] = room.DeckId;
            res["deckName"] = room.DeckName;
            res["totalCardsInDeck"] = room.DeckCards.Count;
            res["remainingCards"] = room.DeckOrder.Count;
            res["hostId"] = room.HostId;
            res["mediatorId"] = room.MediatorId;
            res["settings"] = room.Settings;
            res["players"] = room.Players;
            res["currentCard"] = cardPayload;
            res["revealedClues"] = room.RevealedClues.ToList();
            res["roundStatus"] = room.RoundStatus;
            res["roundWinner"] = room.RoundWinner;
            res["guesses"] = room.Guesses.Skip(guessSkip).ToList();
            res["roundNumber"] = room.RoundNumber;
            res["history"] = room.History.Skip(histSkip).ToList();
            return res;
        }

        private void BroadcastRoom(RoomState room)
        {
            List<SseClient> snapshot;
            var payloads = new Dictionary<string, byte[]>();
            lock (room.SyncRoot)
            {
                snapshot = room.Clients.ToList();
                var ser = CreateSerializer();
                foreach (SseClient c in snapshot)
                {
                    if (!payloads.ContainsKey(c.PlayerId))
                    {
                        string json = ser.Serialize(SanitizeRoomForPlayer(room, c.PlayerId));
                        payloads[c.PlayerId] = Encoding.UTF8.GetBytes("event: state\ndata: " + json + "\n\n");
                    }
                }
            }

            var dead = new List<SseClient>();
            foreach (SseClient client in snapshot)
            {
                if (client.Closed) { dead.Add(client); continue; }
                try
                {
                    byte[] data = payloads[client.PlayerId];
                    lock (client.WriteLock)
                    {
                        client.Response.OutputStream.Write(data, 0, data.Length);
                        client.Response.OutputStream.Flush();
                    }
                }
                catch
                {
                    client.Closed = true;
                    dead.Add(client);
                }
            }

            if (dead.Count > 0)
            {
                lock (room.SyncRoot)
                {
                    foreach (SseClient d in dead) room.Clients.Remove(d);
                }
            }
        }

        private void FinishRoundWithWinner(RoomState room, Dictionary<string, object> winnerPlayer)
        {
            var clues = ToStringList(room.CurrentCard != null && room.CurrentCard.ContainsKey("clues") ? room.CurrentCard["clues"] : null);
            int totalClues = clues.Count > 0 ? clues.Count : 20;
            int opened = room.RevealedClues.Count;
            int winnerPoints = Math.Max(1, totalClues - opened);
            int mediatorPoints = opened;

            int prevScore = Convert.ToInt32(winnerPlayer["score"]);
            winnerPlayer["score"] = prevScore + winnerPoints;
            int prevPos = winnerPlayer.ContainsKey("position") ? Convert.ToInt32(winnerPlayer["position"]) : 0;
            winnerPlayer["position"] = Math.Min(40, prevPos + winnerPoints);

            var mediator = room.Players.FirstOrDefault(p => GetStr(p, "id", "") == room.MediatorId);
            int actualMedPts = 0;
            if (mediator != null && GetStr(mediator, "id", "") != GetStr(winnerPlayer, "id", ""))
            {
                mediator["score"] = Convert.ToInt32(mediator["score"]) + mediatorPoints;
                int medPos = mediator.ContainsKey("position") ? Convert.ToInt32(mediator["position"]) : 0;
                mediator["position"] = Math.Min(40, medPos + mediatorPoints);
                actualMedPts = mediatorPoints;
            }

            room.RoundStatus = "revealed";
            room.RoundWinner = new Dictionary<string, object>
            {
                { "playerId", winnerPlayer["id"] },
                { "playerName", winnerPlayer["name"] },
                { "points", winnerPoints },
                { "mediatorName", mediator != null ? mediator["name"] : "" },
                { "mediatorPoints", actualMedPts },
                { "cluesOpened", opened }
            };

            room.History.Add(new Dictionary<string, object>
            {
                { "round", room.RoundNumber },
                { "answer", GetStr(room.CurrentCard, "answer", "") },
                { "category", GetStr(room.CurrentCard, "category", "") },
                { "winnerName", winnerPlayer["name"] },
                { "winnerPoints", winnerPoints },
                { "mediatorName", mediator != null ? mediator["name"] : "" },
                { "mediatorPoints", actualMedPts },
                { "cluesOpened", opened }
            });
        }

        private Dictionary<string, object> ReadJsonBody(HttpListenerRequest req)
        {
            using (var reader = new StreamReader(req.InputStream, Encoding.UTF8))
            {
                string raw = reader.ReadToEnd();
                if (string.IsNullOrWhiteSpace(raw)) return new Dictionary<string, object>();
                object parsed = CreateSerializer().DeserializeObject(raw);
                var dict = parsed as Dictionary<string, object>;
                return dict ?? new Dictionary<string, object>();
            }
        }

        private void SendJson(HttpListenerResponse res, int statusCode, object data)
        {
            string json = CreateSerializer().Serialize(data);
            byte[] buf = Encoding.UTF8.GetBytes(json);
            res.StatusCode = statusCode;
            res.ContentType = "application/json; charset=utf-8";
            res.Headers["Access-Control-Allow-Origin"] = "*";
            res.Headers["Cache-Control"] = "no-cache";
            res.ContentLength64 = buf.Length;
            res.OutputStream.Write(buf, 0, buf.Length);
            res.OutputStream.Close();
        }

        public void Start()
        {
            HttpListener listener = new HttpListener();
            listener.Prefixes.Add("http://localhost:" + _port + "/");
            listener.Prefixes.Add("http://127.0.0.1:" + _port + "/");
            listener.Start();

            Console.WriteLine("");
            Console.WriteLine("  PERFIL ONLINE rodando em http://localhost:" + _port);
            Console.WriteLine("  Pressione Ctrl+C para encerrar.");
            Console.WriteLine("");

            // Keepalive timer for SSE clients
            var keepAliveTimer = new Timer(_ =>
            {
                byte[] ping = Encoding.UTF8.GetBytes(": ping\n\n");
                foreach (var kv in _rooms)
                {
                    var room = kv.Value;
                    List<SseClient> snapshot;
                    lock (room.SyncRoot) snapshot = room.Clients.ToList();
                    foreach (SseClient c in snapshot)
                    {
                        if (c.Closed) continue;
                        try
                        {
                            lock (c.WriteLock)
                            {
                                c.Response.OutputStream.Write(ping, 0, ping.Length);
                                c.Response.OutputStream.Flush();
                            }
                        }
                        catch
                        {
                            c.Closed = true;
                            lock (room.SyncRoot) room.Clients.Remove(c);
                        }
                    }
                }
            }, null, 15000, 15000);

            while (listener.IsListening)
            {
                try
                {
                    HttpListenerContext ctx = listener.GetContext();
                    Task.Run(() => HandleRequest(ctx));
                }
                catch
                {
                    break;
                }
            }

            keepAliveTimer.Dispose();
        }

        private void HandleRequest(HttpListenerContext ctx)
        {
            HttpListenerRequest req = ctx.Request;
            HttpListenerResponse res = ctx.Response;
            string path = req.Url.AbsolutePath;
            string method = req.HttpMethod.ToUpperInvariant();

            try
            {
                if (method == "OPTIONS")
                {
                    res.StatusCode = 204;
                    res.Headers["Access-Control-Allow-Origin"] = "*";
                    res.Headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, DELETE, OPTIONS";
                    res.Headers["Access-Control-Allow-Headers"] = "Content-Type";
                    res.OutputStream.Close();
                    return;
                }

                if (path == "/api/health")
                {
                    SendJson(res, 200, new Dictionary<string, object> { { "ok", true }, { "mode", "dotnet" }, { "rooms", _rooms.Count } });
                    return;
                }

                // --- DECKS ---
                if (path == "/api/decks" && method == "GET")
                {
                    SendJson(res, 200, ReadDecks());
                    return;
                }

                if (path == "/api/decks" && method == "POST")
                {
                    var body = ReadJsonBody(req);
                    var decks = ReadDecks();
                    var rawCards = ToListOfDict(body.ContainsKey("cards") ? body["cards"] : null);
                    var cleanCards = new List<Dictionary<string, object>>();
                    foreach (var c in rawCards)
                    {
                        var clues = ToStringList(c.ContainsKey("clues") ? c["clues"] : null).Take(20).ToList();
                        cleanCards.Add(new Dictionary<string, object>
                        {
                            { "id", GetStr(c, "id", GenerateId("card")) },
                            { "category", GetStr(c, "category", "Coisa") },
                            { "answer", GetStr(c, "answer", "").Trim() },
                            { "aliases", ToStringList(c.ContainsKey("aliases") ? c["aliases"] : null) },
                            { "clues", clues }
                        });
                    }
                    var newDeck = new Dictionary<string, object>
                    {
                        { "id", GetStr(body, "id", GenerateId("deck")) },
                        { "name", GetStr(body, "name", "Novo Deck").Trim() },
                        { "description", GetStr(body, "description", "").Trim() },
                        { "author", GetStr(body, "author", "Comunidade").Trim() },
                        { "tags", ToStringList(body.ContainsKey("tags") ? body["tags"] : null) },
                        { "createdAt", DateTime.UtcNow.ToString("o") },
                        { "cards", cleanCards }
                    };
                    decks.Insert(0, newDeck);
                    WriteDecks(decks);
                    SendJson(res, 201, newDeck);
                    return;
                }

                Match deckMatch = Regex.Match(path, @"^/api/decks/([^/]+)$");
                if (deckMatch.Success)
                {
                    string deckId = Uri.UnescapeDataString(deckMatch.Groups[1].Value);
                    if (method == "PUT")
                    {
                        var body = ReadJsonBody(req);
                        var decks = ReadDecks();
                        int idx = decks.FindIndex(d => GetStr(d, "id", "") == deckId);
                        if (idx == -1) { SendJson(res, 404, new Dictionary<string, object> { { "error", "Deck nao encontrado" } }); return; }
                        var existing = decks[idx];
                        if (body.ContainsKey("name")) existing["name"] = GetStr(body, "name", "").Trim();
                        if (body.ContainsKey("description")) existing["description"] = GetStr(body, "description", "").Trim();
                        if (body.ContainsKey("author")) existing["author"] = GetStr(body, "author", "").Trim();
                        if (body.ContainsKey("tags")) existing["tags"] = ToStringList(body["tags"]);
                        if (body.ContainsKey("cards")) existing["cards"] = ToListOfDict(body["cards"]);
                        existing["updatedAt"] = DateTime.UtcNow.ToString("o");
                        WriteDecks(decks);
                        SendJson(res, 200, existing);
                        return;
                    }
                    if (method == "DELETE")
                    {
                        var decks = ReadDecks();
                        int removed = decks.RemoveAll(d => GetStr(d, "id", "") == deckId);
                        if (removed == 0) { SendJson(res, 404, new Dictionary<string, object> { { "error", "Deck nao encontrado" } }); return; }
                        WriteDecks(decks);
                        SendJson(res, 200, new Dictionary<string, object> { { "deleted", deckId } });
                        return;
                    }
                }

                // --- ROOMS ---
                if (path == "/api/rooms" && method == "POST")
                {
                    var body = ReadJsonBody(req);
                    var decks = ReadDecks();
                    string wantedDeckId = GetStr(body, "deckId", "");
                    var deck = decks.FirstOrDefault(d => GetStr(d, "id", "") == wantedDeckId) ?? decks.FirstOrDefault();
                    var cards = deck != null ? ToListOfDict(deck.ContainsKey("cards") ? deck["cards"] : null) : new List<Dictionary<string, object>>();
                    if (deck == null || cards.Count == 0)
                    {
                        SendJson(res, 400, new Dictionary<string, object> { { "error", "Selecione um deck com pelo menos 1 carta." } });
                        return;
                    }

                    string code = GenerateRoomCode();
                    string playerId = GenerateId("p");
                    string playerName = GetStr(body, "playerName", "Anfitriao").Trim();
                    if (string.IsNullOrEmpty(playerName)) playerName = "Anfitriao";
                    if (playerName.Length > 24) playerName = playerName.Substring(0, 24);

                    var rawSettings = body.ContainsKey("settings") ? (body["settings"] as Dictionary<string, object>) : null;
                    var room = new RoomState();
                    room.Code = code;
                    room.DeckId = GetStr(deck, "id", "");
                    room.DeckName = GetStr(deck, "name", "Deck");
                    room.DeckCards = cards;
                    room.DeckOrder = ShuffleIds(cards);
                    room.HostId = playerId;
                    room.MediatorId = playerId;
                    room.Settings = new Dictionary<string, object>
                    {
                        { "allowPlayersReveal", GetBool(rawSettings, "allowPlayersReveal", true) },
                        { "autoApproveExact", GetBool(rawSettings, "autoApproveExact", true) },
                        { "rotateMediator", GetBool(rawSettings, "rotateMediator", true) }
                    };
                    room.Players.Add(new Dictionary<string, object>
                    {
                        { "id", playerId },
                        { "name", playerName },
                        { "score", 0 },
                        { "position", 0 },
                        { "color", PlayerColors[0] },
                        { "connected", true }
                    });

                    _rooms[code] = room;
                    SendJson(res, 201, new Dictionary<string, object>
                    {
                        { "code", code },
                        { "playerId", playerId },
                        { "room", SanitizeRoomForPlayer(room, playerId) }
                    });
                    return;
                }

                Match joinMatch = Regex.Match(path, @"^/api/rooms/([A-Za-z0-9]+)/join$");
                if (joinMatch.Success && method == "POST")
                {
                    string code = joinMatch.Groups[1].Value.ToUpperInvariant();
                    RoomState room;
                    if (!_rooms.TryGetValue(code, out room))
                    {
                        SendJson(res, 404, new Dictionary<string, object> { { "error", "Sala nao encontrada. Verifique o codigo!" } });
                        return;
                    }
                    var body = ReadJsonBody(req);
                    string playerName = GetStr(body, "playerName", "Jogador").Trim();
                    if (string.IsNullOrEmpty(playerName)) playerName = "Jogador";
                    if (playerName.Length > 24) playerName = playerName.Substring(0, 24);
                    string existingId = GetStr(body, "playerId", "");

                    Dictionary<string, object> player = null;
                    lock (room.SyncRoot)
                    {
                        if (!string.IsNullOrEmpty(existingId))
                        {
                            player = room.Players.FirstOrDefault(p => GetStr(p, "id", "") == existingId);
                        }
                        if (player != null)
                        {
                            player["connected"] = true;
                            player["name"] = playerName;
                        }
                        else
                        {
                            string pid = GenerateId("p");
                            player = new Dictionary<string, object>
                            {
                                { "id", pid },
                                { "name", playerName },
                                { "score", 0 },
                                { "position", 0 },
                                { "color", PlayerColors[room.Players.Count % PlayerColors.Length] },
                                { "connected", true }
                            };
                            room.Players.Add(player);
                        }
                    }

                    BroadcastRoom(room);
                    string finalPid = GetStr(player, "id", "");
                    Dictionary<string, object> snapshot;
                    lock (room.SyncRoot) snapshot = SanitizeRoomForPlayer(room, finalPid);
                    SendJson(res, 200, new Dictionary<string, object>
                    {
                        { "code", code },
                        { "playerId", finalPid },
                        { "room", snapshot }
                    });
                    return;
                }

                Match eventsMatch = Regex.Match(path, @"^/api/rooms/([A-Za-z0-9]+)/events$");
                if (eventsMatch.Success && method == "GET")
                {
                    string code = eventsMatch.Groups[1].Value.ToUpperInvariant();
                    RoomState room;
                    if (!_rooms.TryGetValue(code, out room))
                    {
                        SendJson(res, 404, new Dictionary<string, object> { { "error", "Sala nao encontrada" } });
                        return;
                    }
                    string playerId = req.QueryString["playerId"] ?? "";

                    res.StatusCode = 200;
                    res.ContentType = "text/event-stream; charset=utf-8";
                    res.Headers["Cache-Control"] = "no-cache";
                    res.Headers["Access-Control-Allow-Origin"] = "*";
                    res.SendChunked = true;

                    var client = new SseClient { Response = res, PlayerId = playerId, Closed = false };
                    byte[] initBytes;
                    lock (room.SyncRoot)
                    {
                        room.Clients.Add(client);
                        string json = CreateSerializer().Serialize(SanitizeRoomForPlayer(room, playerId));
                        initBytes = Encoding.UTF8.GetBytes("event: state\ndata: " + json + "\n\n");
                    }

                    try
                    {
                        lock (client.WriteLock)
                        {
                            res.OutputStream.Write(initBytes, 0, initBytes.Length);
                            res.OutputStream.Flush();
                        }
                    }
                    catch
                    {
                        client.Closed = true;
                        lock (room.SyncRoot) room.Clients.Remove(client);
                    }
                    return;
                }

                Match actionMatch = Regex.Match(path, @"^/api/rooms/([A-Za-z0-9]+)/action$");
                if (actionMatch.Success && method == "POST")
                {
                    string code = actionMatch.Groups[1].Value.ToUpperInvariant();
                    RoomState room;
                    if (!_rooms.TryGetValue(code, out room))
                    {
                        SendJson(res, 404, new Dictionary<string, object> { { "error", "Sala nao encontrada" } });
                        return;
                    }
                    var body = ReadJsonBody(req);
                    string playerId = GetStr(body, "playerId", "");
                    string type = GetStr(body, "type", "");
                    var payload = body.ContainsKey("payload") ? (body["payload"] as Dictionary<string, object>) : null;
                    if (payload == null) payload = new Dictionary<string, object>();

                    string errorMsg = null;
                    int errorCode = 400;
                    Dictionary<string, object> snapshot = null;

                    lock (room.SyncRoot)
                    {
                        var actor = room.Players.FirstOrDefault(p => GetStr(p, "id", "") == playerId);
                        if (actor == null && type != "move_piece") { errorMsg = "Jogador nao pertence a sala"; errorCode = 403; }
                        else
                        {
                            bool isMediator = actor != null && room.MediatorId == playerId;
                            bool isHost = actor != null && room.HostId == playerId;

                            if (type == "draw_card")
                            {
                                if (!isMediator && !isHost) { errorMsg = "Apenas o mediador pode puxar carta."; errorCode = 403; }
                                else
                                {
                                    bool rotSetting = GetBool(room.Settings, "rotateMediator", true);
                                    bool rotPayload = GetBool(payload, "rotate", true);
                                    if (room.RoundStatus == "revealed" && rotSetting && room.Players.Count > 1 && rotPayload)
                                    {
                                        int curIdx = room.Players.FindIndex(p => GetStr(p, "id", "") == room.MediatorId);
                                        int nextIdx = (curIdx + 1) % room.Players.Count;
                                        room.MediatorId = GetStr(room.Players[nextIdx], "id", room.MediatorId);
                                    }
                                    if (room.DeckOrder.Count == 0) room.DeckOrder = ShuffleIds(room.DeckCards);

                                    string filterCat = GetStr(payload, "category", "Todas");
                                    string chosenId = null;
                                    if (!string.IsNullOrEmpty(filterCat) && filterCat != "Todas")
                                    {
                                        int idx = room.DeckOrder.FindIndex(id =>
                                        {
                                            var c = room.DeckCards.FirstOrDefault(card => GetStr(card, "id", "") == id);
                                            return c != null && GetStr(c, "category", "") == filterCat;
                                        });
                                        if (idx != -1)
                                        {
                                            chosenId = room.DeckOrder[idx];
                                            room.DeckOrder.RemoveAt(idx);
                                        }
                                    }
                                    if (chosenId == null && room.DeckOrder.Count > 0)
                                    {
                                        chosenId = room.DeckOrder[0];
                                        room.DeckOrder.RemoveAt(0);
                                    }
                                    room.CurrentCard = room.DeckCards.FirstOrDefault(c => GetStr(c, "id", "") == chosenId) ?? room.DeckCards[0];
                                    room.RevealedClues.Clear();
                                    room.RoundStatus = "playing";
                                    room.RoundWinner = null;
                                    room.Guesses.Clear();
                                    room.RoundNumber++;
                                }
                            }
                            else if (type == "reveal_clue")
                            {
                                if (room.RoundStatus != "playing" || room.CurrentCard == null) { errorMsg = "Nenhuma carta em jogo."; }
                                else if (!isMediator && !GetBool(room.Settings, "allowPlayersReveal", true)) { errorMsg = "Apenas o mediador pode abrir dicas."; errorCode = 403; }
                                else
                                {
                                    var clues = ToStringList(room.CurrentCard["clues"]);
                                    int total = clues.Count;
                                    int idx = -1;
                                    if (GetBool(payload, "random", false))
                                    {
                                        var avail = new List<int>();
                                        for (int i = 0; i < total; i++) if (!room.RevealedClues.Contains(i)) avail.Add(i);
                                        if (avail.Count > 0)
                                        {
                                            lock (_rngLock) idx = avail[_rng.Next(avail.Count)];
                                        }
                                    }
                                    else if (payload.ContainsKey("index") && payload["index"] != null)
                                    {
                                        idx = Convert.ToInt32(payload["index"]);
                                    }
                                    if (idx >= 0 && idx < total && !room.RevealedClues.Contains(idx))
                                    {
                                        room.RevealedClues.Add(idx);
                                    }
                                }
                            }
                            else if (type == "guess")
                            {
                                if (room.RoundStatus != "playing" || room.CurrentCard == null) { errorMsg = "Rodada nao esta ativa."; }
                                else if (isMediator) { errorMsg = "O mediador ja sabe a resposta!"; errorCode = 403; }
                                else
                                {
                                    string text = GetStr(payload, "text", "").Trim();
                                    if (text.Length > 120) text = text.Substring(0, 120);
                                    if (string.IsNullOrEmpty(text)) { errorMsg = "Digite um palpite."; }
                                    else
                                    {
                                        bool autoApprove = GetBool(room.Settings, "autoApproveExact", true);
                                        bool isCorrect = autoApprove && MatchesAnswer(text, room.CurrentCard);
                                        room.Guesses.Add(new Dictionary<string, object>
                                        {
                                            { "id", GenerateId("g") },
                                            { "playerId", actor["id"] },
                                            { "playerName", actor["name"] },
                                            { "playerColor", actor["color"] },
                                            { "text", text },
                                            { "correct", isCorrect },
                                            { "ts", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() }
                                        });
                                        if (isCorrect) FinishRoundWithWinner(room, actor);
                                    }
                                }
                            }
                            else if (type == "approve_guess")
                            {
                                if (!isMediator && !isHost) { errorMsg = "Apenas o mediador pode validar."; errorCode = 403; }
                                else if (room.RoundStatus == "playing")
                                {
                                    string gid = GetStr(payload, "guessId", "");
                                    var g = room.Guesses.FirstOrDefault(x => GetStr(x, "id", "") == gid);
                                    if (g != null)
                                    {
                                        g["correct"] = true;
                                        string wpid = GetStr(g, "playerId", "");
                                        var winner = room.Players.FirstOrDefault(p => GetStr(p, "id", "") == wpid);
                                        if (winner != null) FinishRoundWithWinner(room, winner);
                                    }
                                }
                            }
                            else if (type == "award_player")
                            {
                                if (!isMediator && !isHost) { errorMsg = "Apenas o mediador pode pontuar."; errorCode = 403; }
                                else if (room.RoundStatus == "playing")
                                {
                                    string tpid = GetStr(payload, "targetPlayerId", "");
                                    var winner = room.Players.FirstOrDefault(p => GetStr(p, "id", "") == tpid);
                                    if (winner != null) FinishRoundWithWinner(room, winner);
                                }
                            }
                            else if (type == "give_up_reveal")
                            {
                                if (!isMediator && !isHost) { errorMsg = "Apenas o mediador pode revelar."; errorCode = 403; }
                                else if (room.CurrentCard != null && room.RoundStatus == "playing")
                                {
                                    room.RoundStatus = "revealed";
                                    room.RoundWinner = null;
                                    var med = room.Players.FirstOrDefault(p => GetStr(p, "id", "") == room.MediatorId);
                                    room.History.Add(new Dictionary<string, object>
                                    {
                                        { "round", room.RoundNumber },
                                        { "answer", GetStr(room.CurrentCard, "answer", "") },
                                        { "category", GetStr(room.CurrentCard, "category", "") },
                                        { "winnerName", "Ninguem acertou" },
                                        { "winnerPoints", 0 },
                                        { "mediatorName", med != null ? med["name"] : "" },
                                        { "mediatorPoints", 0 },
                                        { "cluesOpened", room.RevealedClues.Count }
                                    });
                                }
                            }
                            else if (type == "pass_mediator")
                            {
                                if (!isMediator && !isHost) { errorMsg = "Sem permissao."; errorCode = 403; }
                                else
                                {
                                    string tpid = GetStr(payload, "targetPlayerId", "");
                                    if (room.Players.Any(p => GetStr(p, "id", "") == tpid)) room.MediatorId = tpid;
                                }
                            }
                            else if (type == "change_deck")
                            {
                                if (!isMediator && !isHost) { errorMsg = "Sem permissao."; errorCode = 403; }
                                else
                                {
                                    string newDeckId = GetStr(payload, "deckId", "");
                                    var decks = ReadDecks();
                                    var deck = decks.FirstOrDefault(d => GetStr(d, "id", "") == newDeckId);
                                    if (deck != null)
                                    {
                                        var cards = ToListOfDict(deck.ContainsKey("cards") ? deck["cards"] : null);
                                        if (cards.Count > 0)
                                        {
                                            room.DeckId = GetStr(deck, "id", "");
                                            room.DeckName = GetStr(deck, "name", "Deck");
                                            room.DeckCards = cards;
                                            room.DeckOrder = ShuffleIds(cards);
                                            room.CurrentCard = null;
                                            room.RevealedClues.Clear();
                                            room.RoundStatus = "waiting";
                                            room.RoundWinner = null;
                                            room.Guesses.Clear();
                                        }
                                    }
                                }
                            }
                            else if (type == "update_settings")
                            {
                                if (!isHost && !isMediator) { errorMsg = "Sem permissao."; errorCode = 403; }
                                else
                                {
                                    foreach (var kv in payload) room.Settings[kv.Key] = kv.Value;
                                }
                            }
                            else if (type == "move_piece")
                            {
                                string targetId = GetStr(payload, "targetPlayerId", playerId);
                                if (string.IsNullOrEmpty(targetId)) targetId = playerId;
                                var target = room.Players.FirstOrDefault(p => GetStr(p, "id", "") == targetId);
                                if (target != null)
                                {
                                    int nextPos = payload.ContainsKey("position") && payload["position"] != null ? Convert.ToInt32(payload["position"]) : 0;
                                    if (nextPos < 0) nextPos = 0;
                                    if (nextPos > 40) nextPos = 40;
                                    target["position"] = nextPos;
                                }
                            }
                            else if (type == "reset_scores")
                            {
                                if (!isHost) { errorMsg = "Apenas o anfitriao pode zerar o placar."; errorCode = 403; }
                                else
                                {
                                    foreach (var p in room.Players) { p["score"] = 0; p["position"] = 0; }
                                    room.History.Clear();
                                    room.RoundNumber = 0;
                                    room.DeckOrder = ShuffleIds(room.DeckCards);
                                }
                            }

                            if (errorMsg == null) snapshot = SanitizeRoomForPlayer(room, playerId);
                        }
                    }

                    if (errorMsg != null)
                    {
                        SendJson(res, errorCode, new Dictionary<string, object> { { "error", errorMsg } });
                        return;
                    }
                    BroadcastRoom(room);
                    SendJson(res, 200, new Dictionary<string, object> { { "room", snapshot } });
                    return;
                }

                Match getRoomMatch = Regex.Match(path, @"^/api/rooms/([A-Za-z0-9]+)$");
                if (getRoomMatch.Success && method == "GET")
                {
                    string code = getRoomMatch.Groups[1].Value.ToUpperInvariant();
                    RoomState room;
                    if (!_rooms.TryGetValue(code, out room))
                    {
                        SendJson(res, 404, new Dictionary<string, object> { { "error", "Sala nao encontrada" } });
                        return;
                    }
                    string playerId = req.QueryString["playerId"] ?? "";
                    Dictionary<string, object> snapshot;
                    lock (room.SyncRoot) snapshot = SanitizeRoomForPlayer(room, playerId);
                    SendJson(res, 200, snapshot);
                    return;
                }

                // --- STATIC FILES ---
                string rel = path == "/" ? "index.html" : path.TrimStart('/');
                rel = rel.Replace('/', Path.DirectorySeparatorChar);
                string filePath = Path.GetFullPath(Path.Combine(_publicDir, rel));
                string pubFull = Path.GetFullPath(_publicDir);

                if (!filePath.StartsWith(pubFull, StringComparison.OrdinalIgnoreCase))
                {
                    res.StatusCode = 403;
                    res.OutputStream.Close();
                    return;
                }

                if (!File.Exists(filePath))
                {
                    filePath = Path.Combine(_publicDir, "index.html");
                }

                string ext = Path.GetExtension(filePath);
                string mime;
                if (!MimeTypes.TryGetValue(ext, out mime)) mime = "application/octet-stream";

                byte[] bytes = File.ReadAllBytes(filePath);
                res.StatusCode = 200;
                res.ContentType = mime;
                res.ContentLength64 = bytes.Length;
                res.OutputStream.Write(bytes, 0, bytes.Length);
                res.OutputStream.Close();
            }
            catch (Exception ex)
            {
                try
                {
                    SendJson(res, 500, new Dictionary<string, object> { { "error", ex.Message } });
                }
                catch { }
            }
        }
    }
}
'@

Add-Type -TypeDefinition $csharpSource -ReferencedAssemblies "System.Web.Extensions", "System.Core"
$srv = New-Object PerfilOnlineServer.Server($RootDir, $Port)
$srv.Start()
