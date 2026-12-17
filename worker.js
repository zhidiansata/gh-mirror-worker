export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    let rest = decodeURIComponent(url.pathname.slice(1)) + url.search;
    if (rest.startsWith("https:/") && !rest.startsWith("https://")) rest = "https:/" + rest;
    if (!/^https:\/\/([\w.-]+\.)*(github\.com|githubusercontent\.com|githubassets\.com|github\.io|githubapp\.com|build\.nvidia\.com|google\.com|google\.com\.hk|googleapis\.com|googleapis\.cn|gstatic\.com|gstatic\.cn|googleusercontent\.com|ggpht\.com)(\/|$)/.test(rest)) {
      return new Response("usage: /https://github.com/...", { status: 400 });
    }
    const headers = new Headers(request.headers);
    headers.delete("host"); headers.delete("cf-connecting-ip");
    headers.delete("cf-ipcity"); headers.delete("cf-ipcountry");
    headers.delete("cf-ray"); headers.delete("cf-visitor");
    headers.delete("cdn-loop"); headers.delete("x-forwarded-for");
    headers.delete("x-forwarded-proto"); headers.delete("x-real-ip");
    const target = new URL(rest);
    const method = request.method;
    // GET/HEAD 且无凭据、非 git 协议才进边缘缓存（带凭据的绝不入缓存也不读——私有响应以公共 URL 为键会被任何人取走/污染）。
    const hasCreds = request.headers.has("authorization") || request.headers.has("cookie");
    // git 智能协议不进边缘缓存：info/refs 广告含过期时间戳，缓存会给 clone 喂旧货；packfile POST 本就不缓存。
    const isGit = (target.pathname.endsWith("/info/refs") && target.searchParams.get("service") === "git-upload-pack")
      || (method === "POST" && /\/git-(upload|receive)-pack$/.test(target.pathname));
    const cacheable = !isGit && !hasCreds && (method === "GET" || method === "HEAD");
    // 单区间 Range 解析：bytes=start-end / bytes=start-；多区间、后缀式、非 bytes 单位 → null（按直通回源走，不入缓存）。
    const rm = cacheable && method === "GET" ? /^bytes=(\d+)-(\d*)$/.exec((request.headers.get("range") || "").trim()) : null;
    const range = rm ? { start: Number(rm[1]), end: rm[2] === "" ? null : Number(rm[2]) } : null;

    if (cacheable) {
      // 缓存键必须是合法 URL："GET https://..." 这种方法前缀串会让 match 抛 TypeError → 整个请求 500。
      let cached = null;
      try { cached = await caches.default.match(target.toString()); } catch (e) {}
      if (cached) {
        if (range) return sliceResponse(cached, range, method === "HEAD");
        return cached;
      }
    }
    // 未命中：Range 请求向上游拉【完整文件】（剥掉 Range 头）——整文件 tee 进边缘缓存，
    // 客户端要的那一片从这份流里跳偏移吐 206。此后每一片、每一次续传、每一个用户全部命中边缘，不再回源。
    const fullFetch = cacheable && range !== null;
    const upHeaders = new Headers(headers);
    if (fullFetch) upHeaders.delete("range");
    const upstream = await fetch(target, { method, headers: upHeaders, body: request.body, redirect: "follow" });
    if (cacheable && method === "GET" && upstream.ok && upstream.status === 200) {
      // put 对 206/304/Vary:* 会 reject；这里上游恒 200（Range 已剥），catch 掉防未处理拒绝刷屏。
      if (fullFetch) {
        // Range 未命中：缓存支与切片支必须各自独立。旧代码 upstream.clone() 两支共享同一条流，
        // sliceBody 读够这一片就 reader.cancel()，把 clone 出去的缓存流一并掐断，
        // 缓存只剩开头一小截（header 仍是全长）→ 后续高位 Range 命中残流，206 却 0 字节。
        // 显式 tee 成两支：缓存支完整写入不受切片支 cancel 影响，切片支随便 cancel。
        const [cacheBody, clientBody] = upstream.body.tee();
        ctx.waitUntil(
          caches.default.put(target.toString(), new Response(cacheBody, { status: 200, headers: storeHeaders(upstream) }))
            .catch(() => {})
        );
        return sliceResponse(new Response(clientBody, { status: 200, headers: upstream.headers }), range, false);
      }
      ctx.waitUntil(
        caches.default.put(target.toString(), new Response(upstream.clone().body, { status: 200, headers: storeHeaders(upstream) }))
          .catch(() => {})
      );
    }
    if (fullFetch && upstream.ok && upstream.status === 200) {
      return sliceResponse(upstream, range, false);
    }
    return upstream;
  }
}

// 入库响应头：TTL 由代码定死（本 worker 只跑 release 下载，内容不可变），全量一个月；其余头透传上游。
function storeHeaders(upstream) {
  const h = new Headers(upstream.headers);
  h.set("cache-control", "public, max-age=2592000"); // 30 天
  return h;
}

// 从【完整文件】流里跳到 start、吐到 end（闭区间），输出 206 流。跳过用流式丢弃，内存恒定；到末端即 cancel 上游，不再白拉。
function sliceBody(reader, start, end) {
  let skipped = 0;
  let sent = 0;
  const want = end === null ? null : end - start + 1;
  return new ReadableStream({
    async pull(controller) {
      if (want !== null && sent >= want) {
        controller.close();
        try { await reader.cancel(); } catch (e) {}
        return;
      }
      // 一直读到能吐出非空数据为止：跳过的整块不能 return（那会交出空 chunk 把流挂死），
      // 必须继续 read 下一块。高位 start 要跨过几十块，这里曾导致 206 但 0 字节。
      for (;;) {
        const { value, done } = await reader.read();
        if (done) { controller.close(); return; }
        let chunk = value;
        if (skipped < start) {
          const skip = Math.min(start - skipped, chunk.byteLength);
          skipped += skip;
          chunk = chunk.subarray(skip);
          if (chunk.byteLength === 0) continue; // 整块被跳过：读下一块，别 return
        }
        if (want !== null && sent + chunk.byteLength > want) {
          chunk = chunk.subarray(0, want - sent);
        }
        sent += chunk.byteLength;
        controller.enqueue(chunk);
        return;
      }
    },
    cancel() {
      try { reader.cancel(); } catch (e) {}
    }
  });
}

// 206 切片响应：命中缓存从缓存副本切，未命中从整文件上游流切；HEAD 只回头。
function sliceResponse(full, range, headOnly) {
  const cl = Number(full.headers.get("content-length") || 0) || null;
  const start = range.start;
  let end = range.end;
  if (end === null && cl !== null) end = cl - 1;
  if (cl !== null && start >= cl) {
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${cl}` } });
  }
  const h = new Headers(full.headers);
  h.set("content-range", `bytes ${start}-${end ?? ""}/${cl ?? "*"}`);
  if (end !== null) h.set("content-length", String(end - start + 1));
  else h.delete("content-length");
  if (headOnly || !full.body) return new Response(null, { status: 206, headers: h });
  return new Response(sliceBody(full.body.getReader(), start, end), { status: 206, headers: h });
}
