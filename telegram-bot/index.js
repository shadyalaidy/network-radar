// بوت متجر تليجرام — Cloudflare Worker (خطة مجانية، webhook)
// روابط مجانية + بيع أكواد توكنات Muse، ولوحة تحكم جوه البوت.
// الأسرار (BOT_TOKEN و WEBHOOK_SECRET) بتتحط من داشبورد Cloudflare كـ Secrets،
// مش موجودة في الكود ده خالص. الحالة بتتخزن في Workers KV (binding اسمه STORE).

const STATE_KEY = "state:v1";

function defaultState() {
  return {
    settings: { admin_id: null, store_open: true, payment_instructions: "" },
    users: {},        // id -> {username, first_name, created}
    links: [],        // {id, title, url, description}
    products: [],     // {id, name, description, price, active}
    codes: {},        // product_id -> [code, ...] المتاح بس؛ اللي اتسلّم بيتمسح
    orders: [],       // {id, user_id, product_id, price, status, proof_text, proof_photo, created, decided}
    states: {},       // user_id -> {state, data}
    processed: [],    // آخر update_ids لمنع التكرار
    seq: { link: 0, product: 0, order: 0 },
  };
}

const STATUS_AR = {
  pending: "⏳ قيد المراجعة",
  delivered: "✅ تم التسليم",
  rejected: "❌ مرفوض",
};

function fmtPrice(price) {
  const n = Number(price);
  return Number.isInteger(n) ? String(n) : String(n);
}

function kb(rows) { return { inline_keyboard: rows }; }
function btn(text, data) { return { text, callback_data: data }; }
function urlBtn(text, url) { return { text, url }; }

// ------------------------------------------------------------ Telegram API
function makeApi(env, fetchFn) {
  async function call(method, params = {}) {
    const token = String(env.BOT_TOKEN || "").trim().replace(/^bot/, "");
    const res = await fetchFn(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    });
    try { return await res.json(); } catch { return { ok: false }; }
  }
  return {
    call,
    sendMessage(chat_id, text, reply_markup) {
      const p = { chat_id, text };
      if (reply_markup) p.reply_markup = reply_markup;
      return call("sendMessage", p);
    },
    sendPhoto(chat_id, photo, caption, reply_markup) {
      const p = { chat_id, photo };
      if (caption) p.caption = caption;
      if (reply_markup) p.reply_markup = reply_markup;
      return call("sendPhoto", p);
    },
    async answerCallback(callback_query_id, text) {
      const p = { callback_query_id };
      if (text) p.text = text;
      try { return await call("answerCallbackQuery", p); } catch { return null; }
    },
  };
}

// ------------------------------------------------------------------- Bot
class StoreBot {
  constructor(api, s) { this.api = api; this.s = s; }

  get adminId() { return this.s.settings.admin_id; }
  isAdmin(userId) { return this.adminId !== null && userId === this.adminId; }
  get storeOpen() { return this.s.settings.store_open !== false; }
  stock(productId) { return (this.s.codes[productId] || []).length; }
  product(id) { return this.s.products.find((p) => p.id === id) || null; }

  rememberUser(user) {
    if (!user || user.id == null) return;
    const prev = this.s.users[user.id] || {};
    this.s.users[user.id] = {
      username: user.username || null,
      first_name: user.first_name || null,
      created: prev.created || Math.floor(Date.now() / 1000),
    };
  }
  setState(userId, state, data = {}) {
    if (state === null) delete this.s.states[userId];
    else this.s.states[userId] = { state, data };
  }
  getState(userId) {
    const st = this.s.states[userId];
    return st ? [st.state, st.data || {}] : [null, {}];
  }

  mainMenu(userId) {
    const rows = [
      [btn("🎁 الروابط المجانية", "free")],
      [btn("🛒 شراء توكنات", "shop")],
      [btn("📦 طلباتي", "myorders"), btn("💬 الدعم", "support")],
    ];
    if (this.isAdmin(userId)) rows.push([btn("🛠 لوحة التحكم", "admin")]);
    return kb(rows);
  }
  showMain(chatId, userId, text = "أهلًا بيك 👋 اختار من القائمة:") {
    return this.api.sendMessage(chatId, text, this.mainMenu(userId));
  }
  backKb(target = "main") { return kb([[btn("🔙 رجوع", target)]]); }

  async handleUpdate(update) {
    const id = update.update_id;
    if (id != null) {
      if (this.s.processed.includes(id)) return; // تحديث مكرر
      this.s.processed.push(id);
      if (this.s.processed.length > 500) this.s.processed = this.s.processed.slice(-500);
    }
    if (update.callback_query) await this.handleCallback(update.callback_query);
    else if (update.message) await this.handleMessage(update.message);
  }

  async handleMessage(msg) {
    const user = msg.from || {};
    const userId = user.id;
    const chatId = (msg.chat || {}).id ?? userId;
    if (userId == null) return;
    this.rememberUser(user);
    const text = (msg.text || "").trim();

    if (text === "/claim_admin") return this.claimAdmin(chatId, userId);
    if (text === "/start" || text === "/menu") {
      this.setState(userId, null);
      if (!this.storeOpen && !this.isAdmin(userId))
        return this.api.sendMessage(chatId, "المتجر مقفول مؤقتًا 🔒 جرّب تاني بعدين.");
      return this.showMain(chatId, userId,
        "أهلًا بيك في المتجر 👋\nهنا هتلاقي روابط مجانية تكسب منها توكنات Muse، " +
        "ولو المجاني خلص تقدر تشتري من قسم الشراء.");
    }
    if (text === "/admin") {
      if (this.isAdmin(userId)) return this.showAdmin(chatId);
      return this.api.sendMessage(chatId, "الأمر ده للأدمن بس.");
    }
    if (text === "/cancel") {
      this.setState(userId, null);
      return this.showMain(chatId, userId, "اتلغى ✅");
    }
    const [state, data] = this.getState(userId);
    if (state) return this.handleState(chatId, userId, msg, state, data);
    return this.showMain(chatId, userId);
  }

  async claimAdmin(chatId, userId) {
    if (this.adminId === null) {
      this.s.settings.admin_id = userId;
      await this.api.sendMessage(chatId,
        "تمام ✅ بقيت أدمن البوت، والأمر ده اتقفل خلاص.\n" +
        "افتح /admin عشان تضيف الروابط المجانية والمنتجات والأسعار وطريقة الدفع.");
      return this.showAdmin(chatId);
    }
    if (this.isAdmin(userId))
      return this.api.sendMessage(chatId, "انت الأدمن أصلًا ✅ افتح /admin");
    return this.api.sendMessage(chatId, "الأدمن متعيّن خلاص، الأمر ده مقفول.");
  }

  async handleCallback(cb) {
    const user = cb.from || {};
    const userId = user.id;
    const chatId = ((cb.message || {}).chat || {}).id ?? userId;
    const data = cb.data || "";
    await this.api.answerCallback(cb.id);
    if (userId == null) return;
    this.rememberUser(user);

    if (data === "main") { this.setState(userId, null); return this.showMain(chatId, userId); }
    if (data === "free") return this.showFree(chatId);
    if (data === "shop") return this.showShop(chatId);
    if (data.startsWith("buy:")) return this.startBuy(chatId, userId, Number(data.split(":")[1]));
    if (data === "myorders") return this.showMyOrders(chatId, userId);
    if (data === "support") {
      this.setState(userId, "support_msg");
      return this.api.sendMessage(chatId,
        "اكتب رسالتك للدعم وهتوصل للأدمن، وهيرد عليك هنا. (/cancel للإلغاء)");
    }
    if (data.startsWith("approve:") || data.startsWith("reject:")) {
      if (!this.isAdmin(userId)) return this.api.sendMessage(chatId, "ده للأدمن بس.");
      const [action, orderId] = data.split(":");
      return this.decideOrder(chatId, Number(orderId), action === "approve");
    }
    if (data.startsWith("support_reply:")) {
      if (!this.isAdmin(userId)) return;
      this.setState(userId, "support_reply", { target: Number(data.split(":")[1]) });
      return this.api.sendMessage(chatId, "اكتب ردك على المستخدم: (/cancel للإلغاء)");
    }
    if (data === "admin" || data.startsWith("adm:")) {
      if (!this.isAdmin(userId)) return this.api.sendMessage(chatId, "ده للأدمن بس.");
      return this.handleAdminCallback(chatId, userId, data);
    }
    return this.showMain(chatId, userId);
  }

  // -------------------------------------------------------------- user flow
  showFree(chatId) {
    const links = this.s.links;
    if (!links.length)
      return this.api.sendMessage(chatId,
        "مفيش روابط مجانية متضافة لسه، جرّب قسم الشراء 🛒", this.backKb());
    const rows = links.map((l) => [urlBtn(`🎁 ${l.title}`, l.url)]);
    const text = "🎁 الروابط المجانية:\n" + links.map((l) =>
      `• ${l.title}` + (l.description ? ` — ${l.description}` : "")).join("\n");
    rows.push([btn("🔙 رجوع", "main")]);
    return this.api.sendMessage(chatId, text, kb(rows));
  }

  showShop(chatId) {
    if (!this.storeOpen)
      return this.api.sendMessage(chatId, "المتجر مقفول مؤقتًا 🔒", this.backKb());
    const products = this.s.products.filter((p) => p.active);
    if (!products.length)
      return this.api.sendMessage(chatId, "مفيش منتجات متضافة لسه.", this.backKb());
    const rows = [], lines = ["🛒 المنتجات المتاحة:"];
    for (const p of products) {
      const stock = this.stock(p.id);
      lines.push(`\n• ${p.name} — ${fmtPrice(p.price)} جنيه` +
        (p.description ? `\n  ${p.description}` : "") + `\n  المتاح: ${stock}`);
      rows.push(stock > 0
        ? [btn(`شراء: ${p.name} (${fmtPrice(p.price)} جنيه)`, `buy:${p.id}`)]
        : [btn(`❌ خلص: ${p.name}`, "shop")]);
    }
    rows.push([btn("🔙 رجوع", "main")]);
    return this.api.sendMessage(chatId, lines.join("\n"), kb(rows));
  }

  startBuy(chatId, userId, productId) {
    const product = this.product(productId);
    if (!product || !product.active || this.stock(productId) === 0)
      return this.api.sendMessage(chatId, "المنتج ده مش متاح دلوقتي.", this.backKb("shop"));
    const payment = (this.s.settings.payment_instructions || "").trim();
    if (!payment)
      return this.api.sendMessage(chatId,
        "طريقة الدفع لسه ما اتظبطتش، كلّم الدعم 💬", this.backKb("shop"));
    this.setState(userId, "awaiting_proof", { product_id: productId });
    return this.api.sendMessage(chatId,
      `🛒 ${product.name} — ${fmtPrice(product.price)} جنيه\n\n` +
      `طريقة الدفع:\n${payment}\n\n` +
      "بعد ما تدفع، ابعت هنا صورة إثبات الدفع أو اكتب تفاصيله، " +
      "وهنراجعه ونبعتلك الكود على طول بعد التأكيد. (/cancel للإلغاء)");
  }

  async submitProof(chatId, userId, msg, productId) {
    const product = this.product(productId);
    if (!product) {
      this.setState(userId, null);
      return this.api.sendMessage(chatId, "المنتج ما بقاش موجود.", this.backKb("shop"));
    }
    const photo = msg.photo ? msg.photo[msg.photo.length - 1].file_id : null;
    const proofText = (msg.caption || msg.text || "").trim() || null;
    const order = {
      id: ++this.s.seq.order, user_id: userId, product_id: productId,
      price: product.price, status: "pending", proof_text: proofText,
      proof_photo: photo, created: Math.floor(Date.now() / 1000), decided: null,
    };
    this.s.orders.push(order);
    this.setState(userId, null);
    await this.api.sendMessage(chatId,
      `تمام ✅ طلبك رقم #${order.id} وصل وقيد المراجعة، ` +
      "هنبعتلك الكود هنا أول ما الأدمن يأكد الدفع.", this.mainMenu(userId));
    if (this.adminId) {
      const u = this.s.users[userId];
      const who = u && u.username ? `@${u.username}` : String(userId);
      const caption = `🧾 طلب جديد #${order.id}\nالمنتج: ${product.name}\n` +
        `السعر: ${fmtPrice(product.price)} جنيه\nالمشتري: ${who} (${userId})` +
        (proofText ? `\nإثبات الدفع: ${proofText}` : "");
      const markup = kb([[btn("✅ تأكيد وتسليم", `approve:${order.id}`),
                          btn("❌ رفض", `reject:${order.id}`)]]);
      if (photo) await this.api.sendPhoto(this.adminId, photo, caption, markup);
      else await this.api.sendMessage(this.adminId, caption, markup);
    }
  }

  showMyOrders(chatId, userId) {
    const orders = this.s.orders.filter((o) => o.user_id === userId)
      .slice(-20).reverse();
    if (!orders.length)
      return this.api.sendMessage(chatId, "مفيش طلبات لسه 📦", this.backKb());
    const lines = ["📦 طلباتك:"];
    for (const o of orders) {
      const p = this.product(o.product_id);
      lines.push(`• طلب #${o.id} — ${p ? p.name : "منتج"} — ${fmtPrice(o.price)} جنيه — ` +
        (STATUS_AR[o.status] || o.status));
    }
    return this.api.sendMessage(chatId, lines.join("\n"), this.backKb());
  }

  async decideOrder(chatId, orderId, approve) {
    const order = this.s.orders.find((o) => o.id === orderId);
    if (!order) return this.api.sendMessage(chatId, "الطلب ده مش موجود.");
    if (order.status !== "pending")
      return this.api.sendMessage(chatId,
        `طلب #${orderId} اتحسم خلاص: ${STATUS_AR[order.status]}`);
    const product = this.product(order.product_id);
    if (!approve) {
      order.status = "rejected";
      order.decided = Math.floor(Date.now() / 1000);
      await this.api.sendMessage(order.user_id,
        `طلبك #${orderId} (${product.name}) اترفض ❌ ` +
        "لو دفعت فعلًا، كلّم الدعم من القائمة وابعت الإثبات تاني.");
      return this.api.sendMessage(chatId, `اترفض طلب #${orderId} واتبلغ المشتري.`);
    }
    const codes = this.s.codes[order.product_id] || [];
    if (!codes.length)
      return this.api.sendMessage(chatId,
        `مفيش أكواد في مخزون «${product.name}» ⚠️ ضيف أكواد من لوحة التحكم ` +
        "وبعدين أكّد الطلب، الطلب لسه قيد المراجعة.");
    // سحب الكود وتسليمه مرة واحدة: الحالة بتتحفظ بعد التحديث كله،
    // وdedupe الـ update_id بيمنع إعادة تنفيذ نفس التأكيد.
    const code = codes.shift();
    this.s.codes[order.product_id] = codes;
    order.status = "delivered";
    order.decided = Math.floor(Date.now() / 1000);
    await this.api.sendMessage(order.user_id,
      `مبروك 🎉 طلبك #${orderId} اتأكد.\n${product.name}:\n\n${code}\n\n` +
      "احتفظ بيه وما تشاركهوش مع حد.");
    return this.api.sendMessage(chatId,
      `اتسلّم طلب #${orderId} ✅ فاضل في المخزون: ${this.stock(product.id)}`);
  }

  // ------------------------------------------------------------ admin panel
  showAdmin(chatId) {
    const openLabel = this.storeOpen ? "🔒 قفل المتجر" : "🔓 فتح المتجر";
    const rows = [
      [btn("🎁 الروابط المجانية", "adm:links"), btn("🛒 المنتجات", "adm:products")],
      [btn("💳 طريقة الدفع", "adm:payment"), btn("🧾 الطلبات المعلقة", "adm:orders")],
      [btn("📊 إحصائيات", "adm:stats"), btn("📢 رسالة جماعية", "adm:broadcast")],
      [btn(openLabel, "adm:toggle_open")],
      [btn("🔙 القائمة الرئيسية", "main")],
    ];
    return this.api.sendMessage(chatId, "🛠 لوحة التحكم:", kb(rows));
  }

  async handleAdminCallback(chatId, userId, data) {
    if (data === "admin") return this.showAdmin(chatId);
    const parts = data.split(":");
    const action = parts[1] || "";

    if (action === "toggle_open") {
      this.s.settings.store_open = !this.storeOpen;
      await this.api.sendMessage(chatId,
        this.storeOpen ? "المتجر اتفتح 🔓" : "المتجر اتقفل 🔒");
      return this.showAdmin(chatId);
    }
    if (action === "links") return this.adminLinks(chatId);
    if (action === "link_add") {
      this.setState(userId, "adm_link_title");
      return this.api.sendMessage(chatId, "ابعت عنوان الرابط المجاني: (/cancel للإلغاء)");
    }
    if ((action === "link_del" || action === "link_edit") && parts[2]) {
      const linkId = Number(parts[2]);
      if (action === "link_del") {
        this.s.links = this.s.links.filter((l) => l.id !== linkId);
        await this.api.sendMessage(chatId, "اتمسح الرابط ✅");
        return this.adminLinks(chatId);
      }
      this.setState(userId, "adm_link_edit", { link_id: linkId, step: "title" });
      return this.api.sendMessage(chatId,
        "ابعت العنوان الجديد، أو «-» لو عايز تسيبه زي ما هو:");
    }
    if (action === "products") return this.adminProducts(chatId);
    if (action === "product_add") {
      this.setState(userId, "adm_product_name");
      return this.api.sendMessage(chatId, "ابعت اسم المنتج: (/cancel للإلغاء)");
    }
    if (action === "product" && parts[2]) return this.adminProduct(chatId, Number(parts[2]));
    if (action === "product_del" && parts[2]) {
      const p = this.product(Number(parts[2]));
      if (p) p.active = false;
      await this.api.sendMessage(chatId, "اتشال المنتج من المتجر ✅");
      return this.adminProducts(chatId);
    }
    if (action === "product_edit" && parts[2]) {
      this.setState(userId, "adm_product_edit",
        { product_id: Number(parts[2]), step: "name" });
      return this.api.sendMessage(chatId,
        "ابعت الاسم الجديد، أو «-» لو عايز تسيبه زي ما هو:");
    }
    if (action === "codes_add" && parts[2]) {
      this.setState(userId, "adm_codes", { product_id: Number(parts[2]) });
      return this.api.sendMessage(chatId,
        "الصق الأكواد هنا، كل كود في سطر لوحده: (/cancel للإلغاء)");
    }
    if (action === "payment") {
      const current = (this.s.settings.payment_instructions || "").trim();
      this.setState(userId, "adm_payment");
      return this.api.sendMessage(chatId,
        (current ? "طريقة الدفع الحالية:\n" + current + "\n\n"
                 : "لسه ما فيش طريقة دفع متظبطة.\n") +
        "ابعت نص تعليمات الدفع الجديد (رقم المحفظة، إنستاباي، أي تفاصيل): (/cancel للإلغاء)");
    }
    if (action === "orders") return this.adminOrders(chatId);
    if (action === "stats") return this.adminStats(chatId);
    if (action === "broadcast") {
      this.setState(userId, "adm_broadcast");
      return this.api.sendMessage(chatId,
        "اكتب الرسالة اللي هتوصل لكل مستخدمين البوت: (/cancel للإلغاء)");
    }
    return this.showAdmin(chatId);
  }

  adminLinks(chatId) {
    const rows = [], lines = ["🎁 الروابط المجانية:"];
    if (!this.s.links.length) lines.push("مفيش روابط لسه.");
    for (const l of this.s.links) {
      lines.push(`• ${l.title} — ${l.url}` + (l.description ? `\n  ${l.description}` : ""));
      rows.push([btn(`✏️ ${l.title}`, `adm:link_edit:${l.id}`),
                 btn("🗑 حذف", `adm:link_del:${l.id}`)]);
    }
    rows.push([btn("➕ إضافة رابط", "adm:link_add")]);
    rows.push([btn("🔙 لوحة التحكم", "admin")]);
    return this.api.sendMessage(chatId, lines.join("\n"), kb(rows));
  }

  adminProducts(chatId) {
    const products = this.s.products.filter((p) => p.active);
    const rows = [], lines = ["🛒 المنتجات:"];
    if (!products.length) lines.push("مفيش منتجات لسه.");
    for (const p of products) {
      lines.push(`• ${p.name} — ${fmtPrice(p.price)} جنيه — المخزون: ${this.stock(p.id)}`);
      rows.push([btn(`⚙️ ${p.name}`, `adm:product:${p.id}`)]);
    }
    rows.push([btn("➕ إضافة منتج", "adm:product_add")]);
    rows.push([btn("🔙 لوحة التحكم", "admin")]);
    return this.api.sendMessage(chatId, lines.join("\n"), kb(rows));
  }

  adminProduct(chatId, productId) {
    const p = this.product(productId);
    if (!p) return this.adminProducts(chatId);
    const text = `⚙️ ${p.name}\nالسعر: ${fmtPrice(p.price)} جنيه\n` +
      `الوصف: ${p.description || "—"}\nالمخزون المتاح: ${this.stock(productId)} كود`;
    const rows = [
      [btn("➕ إضافة أكواد للمخزون", `adm:codes_add:${productId}`)],
      [btn("✏️ تعديل", `adm:product_edit:${productId}`),
       btn("🗑 حذف من المتجر", `adm:product_del:${productId}`)],
      [btn("🔙 المنتجات", "adm:products")],
    ];
    return this.api.sendMessage(chatId, text, kb(rows));
  }

  async adminOrders(chatId) {
    const orders = this.s.orders.filter((o) => o.status === "pending");
    if (!orders.length)
      return this.api.sendMessage(chatId, "مفيش طلبات معلقة 🧾",
        kb([[btn("🔙 لوحة التحكم", "admin")]]));
    for (const o of orders) {
      const p = this.product(o.product_id);
      const caption = `🧾 طلب #${o.id} — ${p ? p.name : "منتج"} — ${fmtPrice(o.price)} جنيه\n` +
        `المشتري: ${o.user_id}` +
        (o.proof_text ? `\nإثبات الدفع: ${o.proof_text}` : "");
      const markup = kb([[btn("✅ تأكيد وتسليم", `approve:${o.id}`),
                          btn("❌ رفض", `reject:${o.id}`)]]);
      if (o.proof_photo) await this.api.sendPhoto(chatId, o.proof_photo, caption, markup);
      else await this.api.sendMessage(chatId, caption, markup);
    }
  }

  adminStats(chatId) {
    const users = Object.keys(this.s.users).length;
    const pending = this.s.orders.filter((o) => o.status === "pending").length;
    const delivered = this.s.orders.filter((o) => o.status === "delivered");
    const revenue = delivered.reduce((sum, o) => sum + Number(o.price), 0);
    const text = `📊 إحصائيات:\nالمستخدمين: ${users}\nالطلبات كلها: ${this.s.orders.length}\n` +
      `معلقة: ${pending}\nاتسلمت: ${delivered.length}\n` +
      `الإيرادات (من الطلبات المسلمة): ${fmtPrice(revenue)} جنيه`;
    return this.api.sendMessage(chatId, text, kb([[btn("🔙 لوحة التحكم", "admin")]]));
  }

  // ----------------------------------------------------------- state machine
  async handleState(chatId, userId, msg, state, data) {
    const text = (msg.text || "").trim();

    if (state === "awaiting_proof") {
      if (msg.photo || text) return this.submitProof(chatId, userId, msg, data.product_id);
      return this.api.sendMessage(chatId, "ابعت صورة إثبات الدفع أو اكتب تفاصيله.");
    }
    if (state === "support_msg") {
      if (!text) return this.api.sendMessage(chatId, "اكتب رسالتك نصًا لو سمحت.");
      this.setState(userId, null);
      if (this.adminId && this.adminId !== userId) {
        const u = this.s.users[userId];
        const who = u && u.username ? `@${u.username}` : String(userId);
        await this.api.sendMessage(this.adminId,
          `💬 رسالة دعم من ${who} (${userId}):\n${text}`,
          kb([[btn("↩️ رد", `support_reply:${userId}`)]]));
      }
      return this.api.sendMessage(chatId,
        "وصلت رسالتك للدعم ✅ هنرد عليك هنا.", this.mainMenu(userId));
    }
    if (state === "support_reply" && this.isAdmin(userId)) {
      this.setState(userId, null);
      await this.api.sendMessage(data.target, `💬 رد الدعم:\n${text}`);
      return this.api.sendMessage(chatId, "اتبعت الرد ✅");
    }

    if (!this.isAdmin(userId)) {
      this.setState(userId, null);
      return this.showMain(chatId, userId);
    }

    if (state === "adm_link_title") {
      this.setState(userId, "adm_link_url", { title: text });
      return this.api.sendMessage(chatId, "ابعت الرابط نفسه (يبدأ بـ https://):");
    }
    if (state === "adm_link_url") {
      if (!/^(https?:\/\/|t\.me\/)/.test(text))
        return this.api.sendMessage(chatId, "ده مش رابط صالح، ابعته بيبدأ بـ https://");
      const url = text.startsWith("http") ? text : "https://" + text;
      this.setState(userId, "adm_link_desc", { title: data.title, url });
      return this.api.sendMessage(chatId, "ابعت وصف قصير للرابط، أو «-» لو من غير وصف:");
    }
    if (state === "adm_link_desc") {
      this.s.links.push({
        id: ++this.s.seq.link, title: data.title, url: data.url,
        description: text === "-" ? "" : text,
      });
      this.setState(userId, null);
      await this.api.sendMessage(chatId, "اتضاف الرابط المجاني ✅");
      return this.adminLinks(chatId);
    }
    if (state === "adm_link_edit") return this.editLink(chatId, userId, text, data);
    if (state === "adm_product_name") {
      this.setState(userId, "adm_product_price", { name: text });
      return this.api.sendMessage(chatId, "ابعت السعر بالجنيه (رقم بس، مثال: 150):");
    }
    if (state === "adm_product_price") {
      const price = Number(text.replace(",", "."));
      if (!Number.isFinite(price) || price < 0 || text === "")
        return this.api.sendMessage(chatId, "السعر لازم يكون رقم، جرّب تاني:");
      this.setState(userId, "adm_product_desc", { name: data.name, price });
      return this.api.sendMessage(chatId, "ابعت وصف المنتج، أو «-» لو من غير وصف:");
    }
    if (state === "adm_product_desc") {
      const product = {
        id: ++this.s.seq.product, name: data.name,
        description: text === "-" ? "" : text, price: data.price, active: true,
      };
      this.s.products.push(product);
      this.s.codes[product.id] = this.s.codes[product.id] || [];
      this.setState(userId, null);
      await this.api.sendMessage(chatId,
        "اتضاف المنتج ✅ دلوقتي ضيف أكواد للمخزون عشان يتباع.");
      return this.adminProduct(chatId, product.id);
    }
    if (state === "adm_product_edit") return this.editProduct(chatId, userId, text, data);
    if (state === "adm_codes") {
      const codes = text.split("\n").map((l) => l.trim()).filter(Boolean);
      if (!codes.length)
        return this.api.sendMessage(chatId, "مفيش أكواد في الرسالة، الصق كل كود في سطر:");
      const pid = data.product_id;
      this.s.codes[pid] = (this.s.codes[pid] || []).concat(codes);
      this.setState(userId, null);
      await this.api.sendMessage(chatId,
        `اتضاف ${codes.length} كود ✅ المخزون بقى ${this.stock(pid)}.`);
      return this.adminProduct(chatId, pid);
    }
    if (state === "adm_payment") {
      this.s.settings.payment_instructions = text;
      this.setState(userId, null);
      await this.api.sendMessage(chatId,
        "اتظبطت طريقة الدفع ✅ هتظهر للمشتري قبل ما يبعت الإثبات.");
      return this.showAdmin(chatId);
    }
    if (state === "adm_broadcast") {
      this.setState(userId, null);
      let sent = 0, failed = 0;
      for (const id of Object.keys(this.s.users)) {
        if (Number(id) === userId) continue;
        try {
          const r = await this.api.sendMessage(Number(id), text);
          if (r && r.ok) sent++; else failed++;
        } catch { failed++; }
      }
      return this.api.sendMessage(chatId,
        `اتبعتت الرسالة لـ${sent} مستخدم ✅` + (failed ? ` وفشلت مع ${failed}.` : ""));
    }
    this.setState(userId, null);
    return this.showMain(chatId, userId);
  }

  async editLink(chatId, userId, text, data) {
    const link = this.s.links.find((l) => l.id === data.link_id);
    if (!link) { this.setState(userId, null); return this.adminLinks(chatId); }
    const keep = text === "-";
    if (data.step === "title") {
      data.title = keep ? link.title : text;
      data.step = "url";
      this.setState(userId, "adm_link_edit", data);
      return this.api.sendMessage(chatId, "ابعت الرابط الجديد، أو «-» للإبقاء:");
    }
    if (data.step === "url") {
      if (!keep && !/^https?:\/\//.test(text))
        return this.api.sendMessage(chatId, "الرابط لازم يبدأ بـ https:// أو ابعت «-»:");
      data.url = keep ? link.url : text;
      data.step = "desc";
      this.setState(userId, "adm_link_edit", data);
      return this.api.sendMessage(chatId, "ابعت الوصف الجديد، أو «-» للإبقاء:");
    }
    link.title = data.title;
    link.url = data.url;
    link.description = keep ? link.description : text;
    this.setState(userId, null);
    await this.api.sendMessage(chatId, "اتعدّل الرابط ✅");
    return this.adminLinks(chatId);
  }

  async editProduct(chatId, userId, text, data) {
    const product = this.product(data.product_id);
    if (!product) { this.setState(userId, null); return this.adminProducts(chatId); }
    const keep = text === "-";
    if (data.step === "name") {
      data.name = keep ? product.name : text;
      data.step = "price";
      this.setState(userId, "adm_product_edit", data);
      return this.api.sendMessage(chatId, "ابعت السعر الجديد بالجنيه، أو «-» للإبقاء:");
    }
    if (data.step === "price") {
      if (keep) data.price = product.price;
      else {
        const price = Number(text.replace(",", "."));
        if (!Number.isFinite(price) || price < 0 || text === "")
          return this.api.sendMessage(chatId, "السعر لازم يكون رقم أو «-»:");
        data.price = price;
      }
      data.step = "desc";
      this.setState(userId, "adm_product_edit", data);
      return this.api.sendMessage(chatId, "ابعت الوصف الجديد، أو «-» للإبقاء:");
    }
    product.name = data.name;
    product.price = data.price;
    product.description = keep ? product.description : text;
    this.setState(userId, null);
    await this.api.sendMessage(chatId, "اتعدّل المنتج ✅");
    return this.adminProduct(chatId, product.id);
  }
}

// ------------------------------------------------------------- KV state I/O
async function loadState(env) {
  const raw = await env.STORE.get(STATE_KEY);
  if (!raw) return defaultState();
  try {
    const parsed = JSON.parse(raw);
    return Object.assign(defaultState(), parsed);
  } catch {
    return defaultState();
  }
}
async function saveState(env, state) {
  await env.STORE.put(STATE_KEY, JSON.stringify(state));
}

// ------------------------------------------------------------------- Worker
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return new Response("telegram store bot: ok", { status: 200 });
    }

    // ربط الـ webhook بتليجرام من غير ما يتعامل مع روابط API:
    // افتح /setup?secret=WEBHOOK_SECRET مرة واحدة بعد النشر.
    if (request.method === "GET" && url.pathname === "/setup") {
      if (!env.WEBHOOK_SECRET || url.searchParams.get("secret") !== env.WEBHOOK_SECRET) {
        return new Response("forbidden", { status: 403 });
      }
      if (!env.BOT_TOKEN) return new Response("BOT_TOKEN secret is missing", { status: 500 });
      const api = makeApi(env, fetch);
      const result = await api.call("setWebhook", {
        url: `${url.origin}/webhook`,
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ["message", "callback_query"],
      });
      const me = await api.call("getMe", {});
      return new Response(JSON.stringify({ setWebhook: result, bot: me.result || me }, null, 2), {
        status: result && result.ok ? 200 : 502,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (request.method === "POST" && url.pathname === "/webhook") {
      if (env.WEBHOOK_SECRET) {
        const header = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
        if (header !== env.WEBHOOK_SECRET) return new Response("forbidden", { status: 403 });
      }
      let update;
      try { update = await request.json(); }
      catch { return new Response("bad json", { status: 400 }); }
      const state = await loadState(env);
      const bot = new StoreBot(makeApi(env, fetch), state);
      try {
        await bot.handleUpdate(update);
      } catch (err) {
        // ما نرجعش خطأ لتليجرام عشان ما يعيدش نفس التحديث بلا نهاية
        console.error("update error", err);
      }
      await saveState(env, state);
      return new Response("ok", { status: 200 });
    }

    return new Response("not found", { status: 404 });
  },
};

// للاختبارات المحلية
export { StoreBot, makeApi, defaultState, loadState, saveState, STATE_KEY };
