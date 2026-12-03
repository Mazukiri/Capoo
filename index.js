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

// Đổi chuỗi này mỗi lần sửa code: /status trả nó về để biết Koyeb đã chạy bản mới chưa.
const BUILD = 'ngan-keo-3';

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

function buildPages() {
    pages.clear();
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
            // Components V2 không cho dùng trường content: tiêu đề là một Text Display (type 10).
            const title = { type: 10, content: `**Capoo ${pack.id}** · trang ${page + 1}/${total} · bấm một con để gửi` };
            pages.set(`${pack.id}:${page}`, {
                flags: IS_COMPONENTS_V2,
                components: [title, ...rows].map(raw),
            });
        }
    });
}
buildPages();

// ---------------------------------------------------------------------------------------
// Máy chủ HTTP cho health check của Koyeb. Dùng http có sẵn của Node thay cho Express:
// chỉ có hai đường, khỏi kéo thêm một thư viện (~7 MB RAM).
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
        timings,
    };
}

function startHttp() {
    const port = process.env.PORT || 10000;
    http.createServer((req, res) => {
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
        await client.rest.put(Routes.applicationCommands(client.user.id), { body: commands });
        console.log('Cập nhật lệnh thành công! Các bạn đã có thể dùng /capoo');
    } catch (error) {
        console.error('Lỗi khi cập nhật lệnh:', error);
    }
    syncAppEmojis().catch(error => console.error('[LỖI] đồng bộ app emoji:', error));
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

client.on('interactionCreate', async interaction => {
    try {
        if (interaction.isAutocomplete()) return await onAutocomplete(interaction);
        if (interaction.isButton()) return await onButton(interaction);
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

// Lỗi lọt khỏi các handler async không được làm sập cả bot (Node 20 mặc định thoát tiến
// trình khi có promise bị từ chối mà không ai bắt).
process.on('unhandledRejection', error => console.error('[unhandledRejection]', error));

if (require.main === module) {
    startHttp();
    console.log("Token check:", process.env.DISCORD_TOKEN ? "CÓ TOKEN, độ dài: " + process.env.DISCORD_TOKEN.length : "KHÔNG CÓ TOKEN");
    if (process.env.DISCORD_TOKEN && process.env.DISCORD_TOKEN !== 'your_bot_token_here') {
        client.login(process.env.DISCORD_TOKEN).then(() => {
            console.log("=> LOGIN API THÀNH CÔNG, ĐANG ĐỢI WEBSOCKET GATEWAY KẾT NỐI...");
        }).catch(error => {
            console.error("LỖI KHI ĐĂNG NHẬP BOT:", error);
        });
    } else {
        console.log("Vui lòng điền biến môi trường DISCORD_TOKEN vào file .env!");
    }
}

// Cho script kiểm thử gọi thẳng các hàm mà không đăng nhập Discord.
module.exports = { gifs, packs, pages, START, buildPages, syncAppEmojis, emojiState, onButton, onCapoo, onAutocomplete, sendViaWebhook, who, client, status };
