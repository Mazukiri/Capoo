require('dotenv').config();
const dns = require('dns');
const originalDnsLookup = dns.lookup;
dns.lookup = function (hostname, options, callback) {
    let cb = callback;
    let opts = options;
    if (typeof options === 'function') {
        cb = options;
        opts = { family: 4 };
    } else if (typeof options === 'object' && options !== null) {
        opts = { ...options, family: 4 };
    } else {
        opts = { family: 4 };
    }
    return originalDnsLookup(hostname, opts, cb);
};

const { Client, GatewayIntentBits, Partials, Routes, SlashCommandBuilder, AttachmentBuilder, Options, User } = require('discord.js');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Đổi chuỗi này mỗi lần sửa code: /status trả nó về để biết Koyeb đã chạy bản mới chưa.
const BUILD = 'luoi-cuon-3';

// discord.js 14.11 (ghim vì lỗi IPv6) ra đời trước "tên hiển thị" của Discord nên bỏ qua
// trường global_name. Không có nó, người chưa đặt biệt danh trong server bị webhook gửi
// dưới tên đăng nhập (vd. "ducmai04") thay vì tên hiển thị. Vá đúng chỗ đọc dữ liệu User.
const patchUser = User.prototype._patch;
User.prototype._patch = function (data) {
    patchUser.call(this, data);
    if ('global_name' in data) this.globalName = data.global_name;
};

// Tên + avatar để webhook giả đúng người gửi; ưu tiên biệt danh và avatar riêng trong server.
function who(member, user) {
    return {
        username: member?.nickname || user.globalName || user.username,
        avatarURL: (typeof member?.displayAvatarURL === 'function' ? member : user).displayAvatarURL(),
    };
}

// ---------------------------------------------------------------------------------------
// Kho sticker. Mỗi thư mục gif/<gói>/ là một gói của ngăn kéo. Khoá của một con là tên
// file PNG cùng tên (bỏ đuôi, viết thường, vd. 002-capoo-relax); không có PNG thì là tên
// GIF bỏ số thứ tự đầu. Khoá của mọi gói không trùng nhau nên luồng :tên: nhận cả kho.
// ---------------------------------------------------------------------------------------
const GIF_ROOT = path.join(__dirname, 'gif');
const PNG_ROOT = path.join(__dirname, 'png');
const EMOJI_ROOT = path.join(__dirname, 'emoji');
const stripNum = s => s.replace(/^\d+-/, '');

const gifs = {};            // khoá → sticker
const gifsNormalized = {};  // khoá bỏ hết -/_ → sticker (Discord hay đổi '-' thành '_')
const packs = [];           // [{ id, items }]: items là những con hiện trong ngăn kéo

for (const id of fs.readdirSync(GIF_ROOT).sort()) {
    const dir = path.join(GIF_ROOT, id);
    if (!fs.statSync(dir).isDirectory()) continue;
    const pngDir = path.join(PNG_ROOT, id);
    const pngs = fs.existsSync(pngDir) ? fs.readdirSync(pngDir).filter(f => f.endsWith('.png')) : [];
    const pack = { id, items: [] };
    // Hai file giống hệt nhau chỉ hiện một lần trong ngăn kéo. Chỉ file cùng kích thước
    // mới có thể trùng, nên so kích thước trước và chỉ đọc file khi kích thước trùng,
    // khỏi đọc cả kho lúc khởi động.
    const bySize = new Map();

    for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.gif')).sort()) {
        const stem = file.slice(0, -4);
        const base = stripNum(stem).toLowerCase();
        const png = pngs.find(p => stripNum(p.slice(0, -4)).toLowerCase() === base);
        const key = png ? png.slice(0, -4).toLowerCase() : base;
        const st = {
            key, pack: id, file,
            path: path.join(dir, file),
            emojiPath: path.join(EMOJI_ROOT, id, file),
            emojiName: `${id}_${stem}`.replace(/\W/g, '_').slice(0, 32),
            emoji: null, // { id, name, animated } sau khi đồng bộ Application Emoji
            buf: null,   // nội dung GIF, chỉ đọc khi được gửi lần đầu
        };
        if (gifs[key]) {
            console.warn(`[CẢNH BÁO] Trùng khoá ${key} ở ${gifs[key].pack} và ${id}, giữ bản đầu`);
            continue;
        }
        gifs[key] = st;
        gifsNormalized[key.replace(/[-_]/g, '')] ??= st;
        const size = fs.statSync(st.path).size;
        const sameSize = bySize.get(size) ?? [];
        if (!sameSize.some(other => fs.readFileSync(other.path).equals(fs.readFileSync(st.path)))) {
            bySize.set(size, [...sameSize, st]);
            pack.items.push(st);
        }
    }
    if (pack.items.length) packs.push(pack);
}
const KEYS = Object.keys(gifs);
console.log(`Đã load ${KEYS.length} emoji: ${packs.map(p => `${p.id} (${p.items.length})`).join(', ')}`);

// Đọc GIF lúc cần rồi giữ lại: RAM chỉ chứa những con đã từng được gửi.
async function fileOf(st) {
    st.buf ??= await fs.promises.readFile(st.path);
    return new AttachmentBuilder(st.buf, { name: st.file });
}

const findSticker = name => gifs[name] || gifsNormalized[name.toLowerCase().replace(/[-_]/g, '')];

// ---------------------------------------------------------------------------------------
// Ngăn kéo sticker: bảng chỉ người bấm thấy, 5 hàng x 5 nút sticker, hàng cuối để lật
// trang và đổi gói. Mọi trang dựng sẵn một lần; mỗi cú bấm chỉ là tra bảng.
// custom_id mang đủ trạng thái (s:<khoá>, <:<gói>:<trang>, >:<gói>:<trang>, k:<gói>) nên
// không giữ phiên nào trong RAM, và bảng đang mở vẫn bấm được sau khi deploy lại.
//
// Mỗi lần lật trang là một vòng Việt Nam → Discord (Mỹ) → bot → Discord → Việt Nam, đo được
// ~0,85 s mà phần của bot chỉ ~0,3 s, nên cách nhanh nhất là bớt số lần phải lật. Tin nhắn
// kiểu cũ chỉ có 5 hàng (4 hàng sticker + 1 hàng điều hướng = 20 con); Components V2 cho tới
// 40 thành phần nên chứa được 25 con + hàng điều hướng + dòng tiêu đề (37 thành phần), và
// mỗi gói 45–50 con chỉ còn 2 trang thay vì 3.
// ---------------------------------------------------------------------------------------
const PAGE_SIZE = 25;
const IS_COMPONENTS_V2 = 1 << 15; // MessageFlags.IsComponentsV2; discord.js 14.11 chưa có tên này
const pages = new Map(); // `${gói}:${trang}` → payload dựng sẵn
const START = packs.some(p => p.id === 'v2') ? 'v2:0' : `${packs[0]?.id}:0`;

// discord.js bọc mỗi hàng nút thô vào builder rồi kiểm tra lại từng nút (~0,2 ms một
// trang). Hàng đã dựng sẵn thì bọc trong { toJSON } để nó dùng thẳng.
const raw = row => ({ toJSON: () => row });
const label = key => (stripNum(key).replace(/^(capoo|bugcat)[-_]?/, '') || key).slice(0, 20);

function stickerButton(st) {
    const button = { type: 2, style: 2, custom_id: `s:${st.key}` };
    // Emoji chưa tải lên xong thì tạm hiện tên để nút vẫn bấm được.
    if (st.emoji) button.emoji = st.emoji;
    else button.label = label(st.key);
    return button;
}

const pageUpdateJson = new Map(); // `${gói}:${trang}` → '{"type":7,...}' (lật trang)
const pageReplyJson = new Map();  // `${gói}:${trang}` → '{"type":4,...}' (mở ngăn kéo)

function buildPages() {
    pages.clear();
    pageUpdateJson.clear();
    pageReplyJson.clear();
    packs.forEach((pack, pi) => {
        const total = Math.ceil(pack.items.length / PAGE_SIZE);
        for (let page = 0; page < total; page++) {
            const slice = pack.items.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
            const rows = [];
            for (let r = 0; r < slice.length; r += 5) {
                rows.push({ type: 1, components: slice.slice(r, r + 5).map(stickerButton) });
            }
            // Tối đa 5 nút một hàng: ◀ + nút từng gói + ▶ vừa đủ cho 3 gói.
            // Nhiều gói hơn thì dồn thành một nút xoay vòng sang gói kế tiếp.
            const packButtons = packs.length <= 3
                ? packs.map(p => ({ type: 2, style: p === pack ? 1 : 2, label: p.id, custom_id: `k:${p.id}`, disabled: p === pack }))
                : [{ type: 2, style: 1, label: `${pack.id} ⟳`, custom_id: `k:${packs[(pi + 1) % packs.length].id}` }];
            rows.push({
                type: 1,
                components: [
                    { type: 2, style: 2, label: '◀', custom_id: `<:${pack.id}:${page - 1}`, disabled: page === 0 },
                    ...packButtons,
                    { type: 2, style: 2, label: '▶', custom_id: `>:${pack.id}:${page + 1}`, disabled: page === total - 1 },
                ],
            });
            rows.push({ type: 1, components: [{ type: 2, style: 2, label: '☰ Danh sách cả kho (lướt không phải chờ)', custom_id: 'l' }] });
            // Components V2 không cho dùng trường content: tiêu đề là một Text Display (type 10).
            // Tổng: tiêu đề 1 + 5 hàng sticker 30 + hàng điều hướng 6 + hàng "Danh sách" 2 = 39/40.
            const title = { type: 10, content: `**Capoo ${pack.id}** · trang ${page + 1}/${total} · bấm một con để gửi` };
            const components = [title, ...rows];
            const key = `${pack.id}:${page}`;
            pages.set(key, { flags: IS_COMPONENTS_V2, components: components.map(raw) });
            // Bản JSON dựng sẵn để trả thẳng trong HTTP response khi Discord gọi tới /interactions.
            pageUpdateJson.set(key, JSON.stringify({ type: 7, data: { flags: IS_COMPONENTS_V2, components } }));
            pageReplyJson.set(key, JSON.stringify({ type: 4, data: { flags: IS_COMPONENTS_V2 | 64, components } }));
        }
    });
    buildListPage();
}

// ---------------------------------------------------------------------------------------
// Chế độ danh sách: lật trang lưới nào cũng phải đi một vòng tới máy chủ Discord (~0,9 s từ
// Việt Nam), vì nút bấm không giữ được trang trên máy người dùng. Menu thả xuống thì khác:
// cả 25 lựa chọn của nó nằm sẵn trong tin nhắn trên máy, mở ra và cuộn là tức thì. 6 menu
// (mỗi gói 2) chứa đủ 141 con trong MỘT tin nhắn, nên lướt cả kho không tốn vòng mạng nào;
// chỉ lúc chọn một con để gửi mới cần tới Discord. Chọn xong, bot trả lại đúng trang này
// (type 7) để menu bỏ chọn, nhờ vậy chọn lại đúng con vừa gửi vẫn được.
// ---------------------------------------------------------------------------------------
let listPage = null;
let listUpdateJson = null;

function buildListPage() {
    const rows = [];
    for (const pack of packs) {
        for (let start = 0; start < pack.items.length; start += 25) {
            const part = pack.items.slice(start, start + 25);
            rows.push({
                type: 1,
                components: [{
                    type: 3,
                    custom_id: `L:${pack.id}:${start / 25}`,
                    placeholder: `${pack.id} · con ${start + 1}–${start + part.length}`,
                    options: part.map(st => ({ label: label(st.key), value: st.key, ...(st.emoji ? { emoji: st.emoji } : {}) })),
                }],
            });
        }
    }
    const components = [
        { type: 10, content: '**Capoo · cả kho** · mở một ô để lướt (không phải chờ mạng), chọn một con là gửi' },
        ...rows,
        { type: 1, components: [{ type: 2, style: 2, label: '▦ Về dạng lưới', custom_id: `k:${START.split(':')[0]}` }] },
    ];
    listPage = { flags: IS_COMPONENTS_V2, components: components.map(raw) };
    listUpdateJson = JSON.stringify({ type: 7, data: { flags: IS_COMPONENTS_V2, components } });
}
buildPages();

// ---------------------------------------------------------------------------------------
// Máy chủ HTTP: health check của Koyeb, /status, và /interactions (Discord gọi thẳng, xem
// mục "Tương tác qua HTTP"). Dùng http có sẵn của Node thay cho Express: khỏi kéo thêm một
// thư viện (~7 MB RAM).
// ---------------------------------------------------------------------------------------
const emojiState = { want: 0, have: 0, uploaded: 0, failed: 0, done: false };

function status() {
    return {
        build: BUILD,
        packs: Object.fromEntries(packs.map(p => [p.id, p.items.length])),
        emojiCount: KEYS.length,
        appEmojis: emojiState,
        loggedIn: Boolean(client.user),
        tag: client.user?.tag ?? null,
        guilds: client.guilds?.cache?.size ?? null,
        rssMB: Math.round(process.memoryUsage().rss / 1048576),
        uptimeSeconds: Math.round(process.uptime()),
        wsPing: client.ws?.ping ?? null,
        httpInteractions: httpState,
        activity: { enabled: ACTIVITY, appId: appIdKnown },
        timings,
    };
}

function startHttp(port = process.env.PORT || 10000) {
    return http.createServer((req, res) => {
        if (req.method === 'POST' && req.url === '/interactions') return onHttpInteraction(req, res);
        // Activity: trong Discord, proxy <app id>.discordsays.com trỏ thẳng vào GỐC máy chủ này
        // (Developer Portal chỉ nhận tên miền trần cho root mapping), nên trang nằm ở "/?frame_id=…"
        // và tài nguyên ở /stickers.json, /img/…, /send. Mở thẳng thì dùng /activity/… cho khỏi đụng
        // health check ở "/".
        if (req.method === 'POST' && (req.url === '/activity/send' || req.url === '/send')) return onActivitySend(req, res);
        if (req.method === 'GET' && (/^\/activity(\/|\?|$)/.test(req.url) || /^\/(stickers\.json|img\/)/.test(req.url) || /^\/\?(.*&)?frame_id=/.test(req.url))) return onActivityGet(req, res);
        // /status cho biết bản đang chạy, số gói, tiến độ app emoji, đã vào Discord chưa,
        // để kiểm sau khi deploy mà không cần mở log trên Koyeb.
        if (req.url === '/status') {
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            return res.end(JSON.stringify(status()));
        }
        res.end('Bot is ALIVE!');
    }).listen(port, () => console.log(`Server is running on port ${port}`));
}

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Message, Partials.Channel, Partials.Reaction],
    // Bot không bao giờ đọc lại tin cũ nên khỏi giữ cache tin nhắn (mặc định 200/kênh).
    // ĐỪNG hạ cache member: message.member của discord.js 14.11 đọc từ cache, hạ về 0
    // là mất biệt danh trong server.
    makeCache: Options.cacheWithLimits({ ...Options.DefaultMakeCacheSettings, MessageManager: 0 }),
});

// ---------------------------------------------------------------------------------------
// Đo từng cú bấm để biết chậm ở đâu. Giờ Discord tạo tương tác nằm sẵn trong id (snowflake);
// so với lúc bot nhận gói tin thô, lúc handler chạy và lúc trả lời xong là tách được:
// Discord→bot, discord.js xử lý, bot→Discord. Xem ở /status (40 lần gần nhất).
// ---------------------------------------------------------------------------------------
const createdAt = id => Number((BigInt(id) >> 22n) + 1420070400000n);
const rawSeen = new Map(); // id tương tác → lúc nhận gói thô
const timings = [];

function note(interaction, kind, tHandler, tDone, extra = {}) {
    if (!/^\d+$/.test(interaction.id ?? '')) return; // đo đạc không bao giờ được làm hỏng việc chính
    const created = createdAt(interaction.id);
    const tRaw = rawSeen.get(interaction.id) ?? tHandler;
    rawSeen.delete(interaction.id);
    timings.push({
        kind, at: new Date(created).toISOString().slice(11, 23),
        discordToBot: tRaw - created, djs: tHandler - tRaw, reply: tDone - tHandler, ...extra,
    });
    if (timings.length > 40) timings.shift();
}

client.on('raw', packet => {
    if (packet.t !== 'INTERACTION_CREATE') return;
    if (rawSeen.size > 200) rawSeen.clear();
    rawSeen.set(packet.d.id, Date.now());
});

// 'debug' đổ mọi packet gateway (kể cả heartbeat) ra stdout mỗi giây; ghi stdout là
// thao tác đồng bộ nên nó ăn CPU và I/O ngay trên đường gửi emoji. Bật lại bằng
// DISCORD_DEBUG=1 khi cần soi kết nối.
if (process.env.DISCORD_DEBUG === '1') client.on('debug', console.log);
client.on('warn', console.log);
client.on('error', console.error);

const commands = [
    new SlashCommandBuilder()
        .setName('capoo')
        .setDescription('Gửi một chiếc Capoo! Để trống tên để mở ngăn kéo sticker')
        .addStringOption(option =>
            option.setName('loai')
                .setDescription('Gõ tên Capoo để gửi ngay (để trống để mở ngăn kéo)')
                .setRequired(false)
                .setAutocomplete(true)
        ),
];

// ---------------------------------------------------------------------------------------
// Application Emoji: emoji thuộc về bot (2.000 chỗ), không tốn chỗ emoji của server,
// Discord lưu và tự thu nhỏ. Mỗi lần khởi động chỉ tốn 1 lần gọi để lấy danh sách; con nào
// chưa có (lần đầu, hoặc vừa thêm ảnh) mới tải lên, lần lượt từng con từ emoji/<gói>/
// (ảnh 96 px làm sẵn bằng scripts/prep-emoji.sh). Chạy nền, bot vẫn phục vụ trong lúc tải.
// ---------------------------------------------------------------------------------------
async function syncAppEmojis() {
    const route = `/applications/${client.application.id}/emojis`;
    const { items } = await client.rest.get(route);
    const byName = new Map(items.map(e => [e.name, e]));
    const wanted = packs.flatMap(p => p.items);
    emojiState.want = wanted.length;
    const attach = (st, e) => {
        st.emoji = { id: e.id, name: e.name, animated: e.animated };
        emojiState.have++;
    };

    const missing = [];
    for (const st of wanted) {
        const e = byName.get(st.emojiName);
        if (e) attach(st, e);
        else missing.push(st);
    }
    buildPages();

    for (const st of missing) {
        try {
            const image = `data:image/gif;base64,${(await fs.promises.readFile(st.emojiPath)).toString('base64')}`;
            attach(st, await client.rest.post(route, { body: { name: st.emojiName, image } }));
            emojiState.uploaded++;
            if (emojiState.uploaded % 10 === 0) buildPages(); // ngăn kéo đẹp dần trong lúc tải
        } catch (error) {
            emojiState.failed++;
            console.error(`[LỖI] tải app emoji ${st.emojiName}: ${error.message}`);
        }
    }
    buildPages();
    emojiState.done = true;
    console.log(`App emoji: có ${emojiState.have}/${emojiState.want}, vừa tải lên ${emojiState.uploaded}, lỗi ${emojiState.failed}`);
}

client.once('ready', async () => {
    console.log(`Đã đăng nhập thành công bot: ${client.user.tag}! Capoo đã sẵn sàng!`);
    try {
        if (!appIdKnown) setAppId(client.application.id);
        // Bật Activity thì Discord tự tạo lệnh "Launch" (entry point, type 4). Ghi đè cả danh
        // sách lệnh mà thiếu nó thì Discord từ chối, nên giữ nguyên nó trong danh sách.
        const existing = await client.rest.get(Routes.applicationCommands(client.user.id));
        const entryPoints = existing.filter(c => c.type === 4).map(({ id, application_id, version, guild_id, ...keep }) => keep);
        await client.rest.put(Routes.applicationCommands(client.user.id), { body: [...commands.map(c => c.toJSON()), ...entryPoints] });
        console.log('Cập nhật lệnh thành công! Các bạn đã có thể dùng /capoo');
    } catch (error) {
        console.error('Lỗi khi cập nhật lệnh:', error);
    }
    syncAppEmojis().catch(error => console.error('[LỖI] đồng bộ app emoji:', error));
    if (!httpState.keyLoaded) await loadAppInfo().catch(error => console.error('[LỖI] lấy khoá công khai của app:', error.message));
    syncInteractionsEndpoint().catch(error => console.error('[LỖI] Interactions Endpoint URL:', error));
});

// ---------------------------------------------------------------------------------------
// Gửi qua webhook để giả đúng người gửi.
// ---------------------------------------------------------------------------------------

// Cache webhook theo từng kênh. fetchWebhooks() là một request REST tới Discord và
// dính rate limit theo kênh, nên gọi lại mỗi lần gửi sẽ làm emoji hiện ra chậm.
const webhookCache = new Map();

async function getWebhook(host) {
    const cached = webhookCache.get(host.id);
    if (cached) return cached;

    const webhooks = await host.fetchWebhooks();
    let webhook = webhooks.find(wh => wh.token);
    if (!webhook) {
        webhook = await host.createWebhook({
            name: 'Capoo Webhook',
            avatar: client.user.displayAvatarURL(),
        });
    }
    webhookCache.set(host.id, webhook);
    return webhook;
}

// Thread không có webhook riêng: phải dùng webhook của kênh cha và gửi kèm threadId.
// (discord.js 14.11 không gắn fetchWebhooks cho thread, nên trước đây gửi trong thread
// luôn rơi về nhánh dự phòng.) Webhook đã cache có thể bị admin xoá: gửi hỏng thì bỏ
// cache và thử lại đúng một lần; lỗi lần hai ném ra ngoài cho nhánh dự phòng xử lý.
async function sendViaWebhook(channel, payload) {
    const thread = channel.isThread?.() ? channel : null;
    const host = thread ? thread.parent : channel;
    if (typeof host?.fetchWebhooks !== 'function') throw new Error('Kênh này không dùng được webhook');
    if (thread) payload = { ...payload, threadId: thread.id };
    try {
        return await (await getWebhook(host)).send(payload);
    } catch (error) {
        webhookCache.delete(host.id);
        return await (await getWebhook(host)).send(payload);
    }
}

async function sendAs(interaction, st) {
    const channel = interaction.channel ?? await client.channels.fetch(interaction.channelId);
    return sendViaWebhook(channel, { files: [await fileOf(st)], ...who(interaction.member, interaction.user) });
}

// ---------------------------------------------------------------------------------------
// Tương tác: /capoo, gợi ý tên, nút của ngăn kéo.
// ---------------------------------------------------------------------------------------
// 10062 = tương tác hết hạn, 40060 = đã được xác nhận (cả hai gặp khi hai bản deploy
// chạy chồng nhau trong lúc Koyeb chuyển bản).
const IGNORABLE = new Set([10062, 40060]);

async function onAutocomplete(interaction) {
    const focused = interaction.options.getFocused().toLowerCase();
    await interaction.respond(
        KEYS.filter(key => key.includes(focused)).slice(0, 25).map(key => ({ name: key, value: key }))
    );
}

async function onCapoo(interaction) {
    const loai = interaction.options.getString('loai');
    if (!loai && ACTIVITY) {
        // discord.js 14.11 chưa có hàm cho LAUNCH_ACTIVITY (type 12): gọi callback trực tiếp.
        return client.rest.post(Routes.interactionCallback(interaction.id, interaction.token), { body: { type: 12 }, auth: false });
    }
    if (!loai) {
        if (!pages.has(START)) return interaction.reply({ content: "Chưa có sticker nào.", ephemeral: true });
        return interaction.reply({ ...pages.get(START), ephemeral: true });
    }
    const st = findSticker(loai);
    if (!st) return interaction.reply({ content: 'Capoo này không tồn tại!', ephemeral: true });

    // Xác nhận và gửi cùng lúc thay vì lần lượt: bớt một vòng chờ Discord.
    const [ack, sent] = await Promise.allSettled([interaction.deferReply({ ephemeral: true }), sendAs(interaction, st)]);
    if (ack.status === 'rejected') throw ack.reason;
    if (sent.status === 'rejected') {
        // Không giả danh được (tin nhắn riêng, thiếu quyền webhook...) thì để bot gửi công khai.
        console.error(sent.reason);
        await interaction.followUp({ files: [await fileOf(st)] });
    }
    await interaction.deleteReply();
}

async function onButton(interaction) {
    const tHandler = Date.now();
    const id = interaction.customId;
    if (id === 'l') {
        await interaction.update(listPage);
        return note(interaction, 'mở danh sách', tHandler, Date.now());
    }
    if (id.startsWith('s:')) {
        const st = gifs[id.slice(2)];
        if (!st) return interaction.deferUpdate(); // nút cũ của một con đã bị xoá khỏi kho
        // deferUpdate xác nhận mà không đụng tới bảng, nên ngăn kéo vẫn mở để bấm tiếp.
        let tAck = 0;
        const [ack, sent] = await Promise.allSettled([
            interaction.deferUpdate().then(r => { tAck = Date.now(); return r; }),
            sendAs(interaction, st),
        ]);
        note(interaction, 'sticker', tHandler, Date.now(), { ack: tAck ? tAck - tHandler : null });
        if (ack.status === 'rejected') throw ack.reason;
        if (sent.status === 'rejected') {
            console.error(sent.reason);
            await interaction.followUp({ files: [await fileOf(st)] });
        }
        return;
    }
    // Lật trang / đổi gói: update() vừa xác nhận vừa sửa bảng trong một lần gọi.
    const [kind, packId, n] = id.split(':');
    const page = pages.get(`${packId}:${kind === 'k' ? 0 : Number(n)}`) ?? pages.get(START);
    try {
        await interaction.update(page);
    } catch (error) {
        // Ngăn kéo mở từ bản trước (tin nhắn kiểu cũ, có content) không đổi sang
        // Components V2 bằng update được: mở một ngăn kéo mới thay cho nó.
        if (error.status !== 400) throw error;
        await interaction.reply({ ...page, ephemeral: true });
    }
    note(interaction, kind === 'k' ? 'đổi gói' : 'lật trang', tHandler, Date.now());
}

async function onListSelect(interaction) {
    const st = gifs[interaction.values[0]];
    // Trả lại đúng trang danh sách để menu bỏ chọn, song song với việc gửi sticker.
    const [, sent] = await Promise.allSettled([interaction.update(listPage), st ? sendAs(interaction, st) : null]);
    if (sent.status === 'rejected') {
        console.error(sent.reason);
        await interaction.followUp({ files: [await fileOf(st)] });
    }
}

client.on('interactionCreate', async interaction => {
    try {
        if (interaction.isAutocomplete()) return await onAutocomplete(interaction);
        if (interaction.isButton()) return await onButton(interaction);
        if (interaction.isStringSelectMenu()) return await onListSelect(interaction);
        if (interaction.isChatInputCommand() && interaction.commandName === 'capoo') return await onCapoo(interaction);
    } catch (error) {
        if (!IGNORABLE.has(error.code)) console.error(error);
    }
});

// Tự động thay thế nếu gõ :capoo_love: HOẶC chọn từ emoji tĩnh của server <:capoo_love:123>
client.on('messageCreate', async (message) => {
    // Đa số tin nhắn không có dấu ':' nên khỏi chạy regex.
    if (message.author.bot || !message.content.includes(':')) return;

    // Regex tìm kiếm các đoạn text như :capoo_love:, hoặc emoji thật của discord dạng <:capoo_love:123456789>
    const emojiRegex = /<(a?):([a-zA-Z0-9_\-]+):(\d+)>|:([a-zA-Z0-9_\-]+):/g;
    let match;
    let newContent = message.content;
    const hits = [];

    while ((match = emojiRegex.exec(message.content)) !== null) {
        // match[2] là tên nếu dùng picker (<:tên:id>), match[4] là tên nếu gõ chay (:tên:)
        // Chỉ khớp chính xác (sau khi bỏ -/_). Trước đây chỗ này so bằng includes() hai
        // chiều nên mọi chuỗi ngắn đều dính: ":30:" trong "hop luc 10:30:" khớp bugcat30,
        // khiến bot xoá nhầm tin nhắn thường rồi đăng lại kèm emoji.
        const st = findSticker(match[2] || match[4]);
        if (st) {
            newContent = newContent.replace(match[0], '');
            hits.push(st);
        }
    }
    if (!hits.length) return;

    const files = await Promise.all(hits.map(fileOf));
    const finalContent = newContent.trim() !== '' ? newContent.trim() : ' ';
    const sender = who(message.member, message.author);

    // Gửi bản động và xoá bản gốc cùng lúc: hai tin đổi chỗ cho nhau gần như tức thì,
    // không còn cảnh hiện cả hai trong một nhịp.
    const [sent] = await Promise.allSettled([
        sendViaWebhook(message.channel, { content: finalContent, files, ...sender }),
        message.delete(),
    ]);
    if (sent.status === 'rejected') {
        await message.channel.send({ content: `**${sender.username}**:\n${finalContent}`, files });
    }
});

// ---------------------------------------------------------------------------------------
// Tương tác qua HTTP (Interactions Endpoint URL).
// Qua gateway, Discord đẩy tương tác tới bot rồi bot phải gọi ngược
// POST /interactions/{id}/{token}/callback; riêng lần gọi đó đo được 240–420 ms. Khi app có
// Interactions Endpoint URL, Discord POST thẳng tới /interactions ở đây và bot trả lời ngay
// trong HTTP response bằng JSON dựng sẵn, bỏ hẳn lần gọi ngược kia.
// Bật/tắt bằng HTTP_INTERACTIONS (mặc định bật): lúc khởi động bot tự đặt hoặc gỡ URL của
// app qua PATCH /applications/@me. Gỡ URL thì Discord quay về gateway và các handler
// interactionCreate ở trên chạy lại như cũ.
// ---------------------------------------------------------------------------------------
const HTTP_INTERACTIONS = (process.env.HTTP_INTERACTIONS ?? '1') === '1';
const PUBLIC_URL = process.env.PUBLIC_URL || 'https://mass-anallise-rb7-a2cb58b1.koyeb.app';
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
let verifyKey = null;
const httpState = { wanted: HTTP_INTERACTIONS, endpoint: null, keyLoaded: false, lastError: null };

function setVerifyKey(hex) {
    verifyKey = crypto.createPublicKey({
        key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(hex, 'hex')]),
        format: 'der',
        type: 'spki',
    });
    httpState.keyLoaded = true;
}

// Khoá công khai phải có TRƯỚC khi máy chủ HTTP nhận việc, nếu không tương tác tới sớm sẽ
// bị từ chối chữ ký. Gọi REST thẳng bằng token, không đợi gateway.
async function loadAppInfo() {
    const { REST } = require('discord.js');
    const app = await new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN).get('/applications/@me');
    setVerifyKey(app.verify_key);
    setAppId(app.id);
    httpState.endpoint = app.interactions_endpoint_url || null;
    return app;
}

function verifyDiscord(req, body) {
    const sig = req.headers['x-signature-ed25519'];
    const ts = req.headers['x-signature-timestamp'];
    if (!verifyKey || typeof sig !== 'string' || typeof ts !== 'string') return false;
    try {
        return crypto.verify(null, Buffer.concat([Buffer.from(ts), body]), verifyKey, Buffer.from(sig, 'hex'));
    } catch {
        return false;
    }
}

function noteHttp(i, kind, tIn) {
    if (!/^\d+$/.test(i.id ?? '')) return;
    timings.push({ kind, via: 'http', at: new Date(createdAt(i.id)).toISOString().slice(11, 23), discordToBot: tIn - createdAt(i.id), reply: Date.now() - tIn });
    if (timings.length > 40) timings.shift();
}

function avatarFromRaw(i, user) {
    const cdn = 'https://cdn.discordapp.com';
    const ext = hash => (hash.startsWith('a_') ? 'gif' : 'png');
    if (i.member?.avatar && i.guild_id) return `${cdn}/guilds/${i.guild_id}/users/${user.id}/avatars/${i.member.avatar}.${ext(i.member.avatar)}`;
    if (user.avatar) return `${cdn}/avatars/${user.id}/${user.avatar}.${ext(user.avatar)}`;
    return `${cdn}/embed/avatars/${Number((BigInt(user.id) >> 22n) % 6n)}.png`;
}

async function sendStickerFromRaw(i, st) {
    const user = i.member?.user ?? i.user;
    const sender = { username: i.member?.nick || user.global_name || user.username, avatarURL: avatarFromRaw(i, user) };
    const file = await fileOf(st);
    try {
        const channel = client.channels.cache.get(i.channel_id) ?? await client.channels.fetch(i.channel_id);
        await sendViaWebhook(channel, { files: [file], ...sender });
    } catch (error) {
        // Không giả danh được (tin nhắn riêng, thiếu quyền webhook...) thì để bot gửi công khai.
        await client.rest.post(Routes.webhook(i.application_id, i.token), { body: {}, files: [{ name: st.file, data: file.attachment }] });
    }
}

const json = (res, body) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(body);
};

async function onHttpInteraction(req, res) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const tIn = Date.now();
    const body = Buffer.concat(chunks);
    if (!verifyDiscord(req, body)) {
        res.writeHead(401);
        return res.end('invalid request signature');
    }
    let i;
    try {
        i = JSON.parse(body);
    } catch {
        res.writeHead(400);
        return res.end();
    }
    try {
        await handleHttpInteraction(i, res, tIn);
    } catch (error) {
        console.error('[LỖI] tương tác HTTP:', error);
        if (!res.headersSent) {
            res.writeHead(500);
            res.end();
        }
    }
}

async function handleHttpInteraction(i, res, tIn) {
    if (i.type === 1) return json(res, '{"type":1}'); // PING Discord dùng để kiểm URL

    if (i.type === 4) { // gợi ý tên cho /capoo
        const focused = String(i.data.options?.find(o => o.focused)?.value ?? '').toLowerCase();
        const choices = KEYS.filter(key => key.includes(focused)).slice(0, 25).map(key => ({ name: key, value: key }));
        return json(res, JSON.stringify({ type: 8, data: { choices } }));
    }

    if (i.type === 3 && i.data.component_type === 3) { // chọn một con trong chế độ danh sách
        json(res, listUpdateJson); // trả lại trang để menu bỏ chọn
        noteHttp(i, 'chọn trong danh sách', tIn);
        const st = gifs[i.data.values?.[0]];
        if (st) await sendStickerFromRaw(i, st);
        return;
    }

    if (i.type === 3) { // bấm nút trong ngăn kéo
        const id = i.data.custom_id;
        if (id === 'l') {
            json(res, listUpdateJson);
            return noteHttp(i, 'mở danh sách', tIn);
        }
        if (id.startsWith('s:')) {
            json(res, '{"type":6}'); // xác nhận mà không đụng tới bảng: ngăn kéo vẫn mở
            noteHttp(i, 'sticker', tIn);
            const st = gifs[id.slice(2)];
            if (st) await sendStickerFromRaw(i, st);
            return;
        }
        const [kind, packId, n] = id.split(':');
        json(res, pageUpdateJson.get(`${packId}:${kind === 'k' ? 0 : Number(n)}`) ?? pageUpdateJson.get(START));
        return noteHttp(i, kind === 'k' ? 'đổi gói' : 'lật trang', tIn);
    }

    if (i.type === 2 && i.data.name === 'capoo') {
        const loai = i.data.options?.find(o => o.name === 'loai')?.value;
        if (!loai && ACTIVITY) {
            json(res, '{"type":12}'); // LAUNCH_ACTIVITY: Discord mở lưới cuộn
            return noteHttp(i, 'mở Activity', tIn);
        }
        if (!loai) {
            json(res, pageReplyJson.get(START) ?? '{"type":4,"data":{"content":"Chưa có sticker nào.","flags":64}}');
            return noteHttp(i, 'mở ngăn kéo', tIn);
        }
        const st = findSticker(String(loai));
        if (!st) return json(res, '{"type":4,"data":{"content":"Capoo này không tồn tại!","flags":64}}');
        json(res, '{"type":5,"data":{"flags":64}}'); // "đang nghĩ…" chỉ người gọi thấy, xoá ngay sau khi gửi
        await sendStickerFromRaw(i, st);
        return client.rest.delete(Routes.webhookMessage(i.application_id, i.token, '@original')).catch(() => {});
    }

    return json(res, '{"type":4,"data":{"content":"Lệnh này không còn dùng nữa.","flags":64}}');
}

// Đặt (hoặc gỡ) Interactions Endpoint URL của app cho khớp HTTP_INTERACTIONS. Discord gửi
// PING kiểm URL trước khi nhận; lúc Koyeb đang chuyển bản, PING có thể rơi vào bản cũ chưa
// có /interactions nên thử lại vài lần.
async function syncInteractionsEndpoint() {
    const want = HTTP_INTERACTIONS ? `${PUBLIC_URL}/interactions` : null;
    for (let attempt = 1; attempt <= 6; attempt++) {
        try {
            const app = await client.rest.get('/applications/@me');
            if ((app.interactions_endpoint_url || null) === want) {
                httpState.endpoint = want;
                httpState.lastError = null;
                return;
            }
            const updated = await client.rest.patch('/applications/@me', { body: { interactions_endpoint_url: want } });
            httpState.endpoint = updated.interactions_endpoint_url || null;
            httpState.lastError = null;
            console.log(`Interactions Endpoint URL: ${httpState.endpoint ?? '(đã gỡ, dùng gateway)'}`);
            return;
        } catch (error) {
            httpState.lastError = `${attempt}: ${error.message}`;
            console.error(`[LỖI] đặt Interactions Endpoint URL (lần ${attempt}):`, error.message);
            await new Promise(resolve => setTimeout(resolve, 30000));
        }
    }
}

// ---------------------------------------------------------------------------------------
// Activity: lưới cuộn kiểu Instagram/Zalo chạy NGAY TRÊN MÁY người dùng (một trang web nhỏ
// Discord mở bên trong app, activity/index.html). Đổi gói, cuộn, xem ảnh đều không cần tới
// máy chủ; ảnh có hạn cache 1 năm nên mở lần sau không tải lại. Chỉ lúc chạm một con mới gọi
// POST /send. Trong Discord, trang được proxy qua <app id>.discordsays.com với URL mapping
// "/" → mass-anallise-rb7-a2cb58b1.koyeb.app (tên miền trần; Developer Portal không nhận đường dẫn).
// Bật mặc định (CAPOO_ACTIVITY=0 để tắt): /capoo để trống tên mở thẳng Activity (type 12).
// Activity được bật trong Developer Portal ngày 03/12/2026 (Activities + URL mapping + iOS/Android).
// ---------------------------------------------------------------------------------------
const ACTIVITY = (process.env.CAPOO_ACTIVITY ?? '1') === '1';
const ACTIVITY_HTML = fs.readFileSync(path.join(__dirname, 'activity', 'index.html'), 'utf8');
let activityHtml = ACTIVITY_HTML;
let appIdKnown = null;
const imgFiles = new Map(); // 'v2/002-capoo-relax.gif' → đường dẫn GIF gốc
let stickersJson = '';

function renderActivityHtml() {
    // JSON chèn vào <script>: thoát '<' để chuỗi "</script>" trong dữ liệu không cắt ngang thẻ.
    activityHtml = ACTIVITY_HTML
        .replace('__CLIENT_ID__', () => appIdKnown ?? '')
        .replace('/*__STICKERS__*/null', () => stickersJson.replace(/</g, '\\u003c'));
}

function setAppId(id) {
    appIdKnown = id;
    renderActivityHtml();
}

function buildActivityData() {
    imgFiles.clear();
    stickersJson = JSON.stringify({
        packs: packs.map(p => ({
            id: p.id,
            items: p.items.map(st => {
                const rel = `${p.id}/${st.file}`;
                imgFiles.set(rel, st.path);
                // ?v= đổi theo kích thước file: ảnh đổi thì URL đổi, cache cũ tự bỏ.
                return { k: st.key, n: label(st.key), i: `img/${rel}?v=${fs.statSync(st.path).size}` };
            }),
        })),
    });
}
buildActivityData();
renderActivityHtml();

function onActivityGet(req, res) {
    // "/activity/x" (mở thẳng) và "/x" (qua proxy của Discord) là cùng một tài nguyên.
    const pathname = new URL(req.url, 'http://local').pathname.replace(/^\/activity(?=\/|$)/, '') || '/';
    if (pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
        return res.end(activityHtml);
    }
    if (pathname === '/stickers.json') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-cache' });
        return res.end(stickersJson);
    }
    const file = pathname.startsWith('/img/') && imgFiles.get(decodeURIComponent(pathname.slice('/img/'.length)));
    if (!file) {
        res.writeHead(404);
        return res.end();
    }
    res.writeHead(200, { 'content-type': 'image/gif', 'cache-control': 'public, max-age=31536000, immutable' });
    fs.createReadStream(file).pipe(res);
}

const sendGate = new Map();      // phiên Activity → lúc gửi gần nhất (chặn bấm dồn)
const instanceCache = new Map(); // phiên Activity → { at, data } lấy từ Discord

async function onActivitySend(req, res) {
    const reply = (code, message) => {
        res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(message);
    };
    let body = '';
    for await (const chunk of req) {
        body += chunk;
        if (body.length > 2048) return reply(413, 'Dữ liệu quá dài');
    }
    let instanceId, key;
    try {
        ({ instance_id: instanceId, key } = JSON.parse(body));
    } catch {
        return reply(400, 'Sai dữ liệu');
    }
    const st = gifs[key];
    if (!st || typeof instanceId !== 'string' || !/^[\w.-]{1,128}$/.test(instanceId)) return reply(400, 'Sai dữ liệu');
    const now = Date.now();
    if (now - (sendGate.get(instanceId) ?? 0) < 350) return reply(429, 'Chậm lại chút nhé');
    if (sendGate.size > 500) sendGate.clear();
    sendGate.set(instanceId, now);

    // Không tin dữ liệu từ trang: hỏi Discord phiên này ở kênh nào và ai đang mở.
    let inst = instanceCache.get(instanceId);
    if (!inst || now - inst.at > 60000) {
        try {
            inst = { at: now, data: await client.rest.get(`/applications/${appIdKnown}/activity-instances/${instanceId}`) };
        } catch {
            return reply(403, 'Phiên Activity không hợp lệ');
        }
        if (instanceCache.size > 500) instanceCache.clear();
        instanceCache.set(instanceId, inst);
    }
    const { channel_id: channelId, guild_id: guildId } = inst.data.location ?? {};
    if (!guildId) return reply(400, 'Chỉ gửi được trong server');

    // Phiên có đúng một người thì gửi dưới tên người đó. Đông hơn thì không biết ai vừa chạm
    // (muốn biết phải thêm OAuth), nên gửi dưới tên Capoo.
    let sender = { username: 'Capoo' };
    if (inst.data.users?.length === 1) {
        try {
            const guild = client.guilds.cache.get(guildId) ?? await client.guilds.fetch(guildId);
            const member = await guild.members.fetch(inst.data.users[0]);
            sender = who(member, member.user);
        } catch { /* giữ tên Capoo */ }
    }
    try {
        const channel = client.channels.cache.get(channelId) ?? await client.channels.fetch(channelId);
        await sendViaWebhook(channel, { files: [await fileOf(st)], ...sender });
        reply(200, 'ok');
    } catch (error) {
        console.error('[LỖI] gửi từ Activity:', error.message);
        reply(500, 'Gửi không được');
    }
}

// Lỗi lọt khỏi các handler async không được làm sập cả bot (Node 20 mặc định thoát tiến
// trình khi có promise bị từ chối mà không ai bắt).
process.on('unhandledRejection', error => console.error('[unhandledRejection]', error));

if (require.main === module) {
    (async () => {
        const hasToken = process.env.DISCORD_TOKEN && process.env.DISCORD_TOKEN !== 'your_bot_token_here';
        console.log("Token check:", hasToken ? "CÓ TOKEN, độ dài: " + process.env.DISCORD_TOKEN.length : "KHÔNG CÓ TOKEN");
        if (hasToken) {
            await loadAppInfo().catch(error => console.error('[LỖI] lấy khoá công khai của app:', error.message));
        }
        startHttp();
        if (!hasToken) return console.log("Vui lòng điền biến môi trường DISCORD_TOKEN vào file .env!");
        client.login(process.env.DISCORD_TOKEN).then(() => {
            console.log("=> LOGIN API THÀNH CÔNG, ĐANG ĐỢI WEBSOCKET GATEWAY KẾT NỐI...");
        }).catch(error => {
            console.error("LỖI KHI ĐĂNG NHẬP BOT:", error);
        });
    })();
}

// Cho script kiểm thử gọi thẳng các hàm mà không đăng nhập Discord.
module.exports = { gifs, packs, pages, pageUpdateJson, pageReplyJson, getList: () => ({ listPage, listUpdateJson }), onListSelect, START, buildPages, syncAppEmojis, emojiState, onButton, onCapoo, onAutocomplete, sendViaWebhook, who, client, status, startHttp, setVerifyKey, httpState, setAppId };
