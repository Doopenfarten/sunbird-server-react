// @description Opens a server reaction chooser from the React menu or /serverreact.
// @version 1.1.1
// @platform desktop
// @permissions discord

(() => {
  const channelTypes = new Set([0, 2, 5, 10, 11, 12, 13]);
  const maxChannelWorkers = 6;
  const maxReactionWorkers = 3;
  const requestSpacingMs = 100;
  const initialChannelSpacingMs = 300;
  const minChannelSpacingMs = 120;
  const maxChannelSpacingMs = 3000;
  const messageJumpSpacingMs = 600;
  const maxQueuedJumps = 80;
  const commonEmoji = ["👍", "❤️", "😂", "🎉", "🔥", "👀", "✅", "👋"];
  const customEmoji = /^(?:<a?:([\w]{2,32}):(\d{1,20})>|([\w]{2,32}):(\d{1,20}))$/;
  const snowflake = value => typeof value === "string" && /^\d{1,20}$/.test(value);
  const emojiComponent = /^(?:\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)(?:[\u{E0020}-\u{E007E}]+\u{E007F})?$/u;
  const flagOrKeycap = /^(?:\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3)$/u;
  const emojiText = value => value.replace(/\uFE0F/g, "");
  const canTrack = typeof phoenix.ui.openUrl === "function";
  let picker;
  let activeJob;
  let session = 0;

  function parseEmoji(input, guildEmoji) {
    const text = input.trim();
    const custom = customEmoji.exec(text);
    if (custom) {
      const name = custom[1] ?? custom[3];
      const id = custom[2] ?? custom[4];
      return { id, name, label: `:${name}:`, path: encodeURIComponent(`${name}:${id}`) };
    }
    const named = guildEmoji.find(emoji => `:${emoji.name}:` === text);
    if (named) return parseEmoji(`${named.name}:${named.id}`, []);
    if (text.length > 64 || !(flagOrKeycap.test(text) || text.split("\u200D").every(part => emojiComponent.test(part)))) return;
    return { name: text, label: text, path: encodeURIComponent(text) };
  }

  function closePicker() {
    const panel = picker?.panel;
    picker = undefined;
    panel?.close();
  }

  function stop(job) {
    job.stopped = true;
    clearJumps(job);
    for (const wake of job.waiters) wake();
  }

  function fail(job, error) {
    job.error ??= error.message || "A Discord request failed.";
    stop(job);
  }

  function reset() {
    session += 1;
    closePicker();
    if (activeJob) stop(activeJob);
  }

  phoenix.onUnload(reset);
  phoenix.onAccountSwitch?.(reset);

  function pause(job, milliseconds) {
    return new Promise((resolve, reject) => {
      const wake = () => {
        job.waiters.delete(wake);
        resolve();
      };
      job.waiters.add(wake);
      phoenix.sleep(milliseconds).then(wake, error => {
        job.waiters.delete(wake);
        reject(error);
      });
    });
  }

  function clearJumps(job) {
    for (const jump of job.jumps.splice(0)) jump.done();
  }

  async function followMessages(job) {
    await Promise.resolve();
    try {
      while (job.tracking && !job.stopped && job.jumps.length) {
        const delay = job.nextJump - Date.now();
        if (delay > 0) {
          await pause(job, delay);
          continue;
        }

        const { target, done } = job.jumps.shift();
        try {
          phoenix.ui.openUrl(`discord://-/channels/${job.guildId}/${target.channelId}/${target.messageId}`);
          job.lastJump = target;
          job.nextJump = Date.now() + messageJumpSpacingMs;
        } finally {
          done();
        }
      }
    } catch (error) {
      job.tracking = false;
      clearJumps(job);
      phoenix.log.warn("Server React Track could not open a Discord message link.", error.message);
      phoenix.ui.toast("Track paused because Sunbird could not open a Discord message link.");
      showProgress(job, true);
    } finally {
      job.following = undefined;
    }
  }

  function trackMessage(job, target) {
    if (!job.tracking || job.stopped) return;
    return new Promise(done => {
      job.jumps.push({ target, done });
      job.following ??= followMessages(job);
    });
  }

  function trackSwitch(value, onToggle) {
    return { type: "switch", title: "Track", description: "Jump to each newly reacted message in Discord.", value, onToggle };
  }

  function waitForWrite(job, channel) {
    return new Promise(resolve => {
      const wake = () => {
        job.waiters.delete(wake);
        channel.writeWaiters.delete(wake);
        resolve();
      };
      job.waiters.add(wake);
      channel.writeWaiters.add(wake);
    });
  }

  function markUnavailable(job, channel) {
    if (channel.unavailable) return;
    channel.unavailable = true;
    job.unavailable += 1;
    job.limitedChannels.delete(channel);
    for (const wake of channel.writeWaiters) wake();
  }

  async function request(job, method, path, channel, existingEmoji) {
    const writing = method === "put";
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      while (!job.stopped) {
        if (channel?.unavailable || (writing && channel.joinExistingOnly && !existingEmoji)) return;
        if (writing && channel.serial && channel.inFlight) {
          await waitForWrite(job, channel);
          continue;
        }
        const now = Date.now();
        const due = Math.max(job.cooldown, job.nextRequest, channel?.cooldown ?? 0,
          writing ? channel.nextReaction : 0);
        if (due > now) {
          const cooling = job.cooldown > now || (channel?.cooldown ?? 0) > now;
          await pause(job, cooling ? Math.min(1000, due - now) : due - now);
          if (cooling && !job.stopped) showProgress(job);
          continue;
        }
        job.nextRequest = now + requestSpacingMs;
        if (writing) channel.nextReaction = now + channel.spacing;
        break;
      }
      if (job.stopped) return;

      let response;
      job.pendingRequests += 1;
      if (writing) channel.inFlight += 1;
      showProgress(job);
      try {
        response = await phoenix.discord[method](path);
      } catch (error) {
        if (job.stopped || channel?.unavailable) return;
        if (!/timeout|no answer|network|too many plugin requests/i.test(error?.message ?? "")) throw error;
        if (attempt === 4) {
          if (!channel) throw error;
          markUnavailable(job, channel);
          return;
        }
        const wait = attempt * 1000;
        if (channel) {
          channel.cooldown = Math.max(channel.cooldown, Date.now() + wait);
          channel.serial = true;
          job.limitedChannels.add(channel);
        } else {
          job.cooldown = Math.max(job.cooldown, Date.now() + wait);
        }
        showProgress(job, true);
        continue;
      } finally {
        job.pendingRequests -= 1;
        if (writing) {
          channel.inFlight -= 1;
          for (const wake of channel.writeWaiters) wake();
        }
      }
      if (response.status !== 429) {
        if (writing && response.ok && Date.now() >= channel.cooldown) {
          channel.successes += 1;
          if (channel.successes === 4) {
            channel.spacing = Math.max(minChannelSpacingMs, Math.floor(channel.spacing * 0.8));
            channel.successes = 0;
          }
        }
        return response;
      }
      if (job.stopped || channel?.unavailable) return;
      let details;
      try { details = response.json(); } catch { /* Pause the whole job when the scope is unavailable. */ }
      const seconds = details?.retry_after;
      const wait = Number.isFinite(seconds) ? Math.max(1000, Math.ceil(seconds * 1000)) : 5000;
      if (wait > 3600000) throw new Error("Discord requested a rate-limit pause longer than an hour.");
      const limited = channel && details?.global === false ? channel : job;
      limited.cooldown = Math.max(limited.cooldown, Date.now() + wait);
      if (limited === channel) {
        channel.serial = true;
        job.limitedChannels.add(channel);
        if (writing) {
          channel.spacing = Math.min(maxChannelSpacingMs, Math.max(channel.spacing * 2, Math.min(wait, 2000)));
          channel.successes = 0;
        }
        if (attempt === 4) {
          markUnavailable(job, channel);
          return;
        }
      }
      showProgress(job, true);
    }
    throw new Error("Discord kept rate-limiting the job. It stopped after the last successful reaction.");
  }

  function showProgress(job, force = false) {
    const now = Date.now();
    if (!force && now < job.nextUpdate) return;
    job.nextUpdate = now + 500;
    const channelWaits = [];
    for (const channel of job.limitedChannels) {
      if (channel.cooldown > now) channelWaits.push(channel.cooldown - now);
      else job.limitedChannels.delete(channel);
    }
    let status;
    if (job.stopped) status = "Stopping…";
    else if (job.cooldown > now) status = `Waiting for Discord · retry in ${Math.ceil((job.cooldown - now) / 1000)}s`;
    else if (job.finishingTrack) status = `Reactions complete · ${job.jumps.length} Track jumps left`;
    else if (job.total === undefined) status = "Finding channels and active threads…";
    else if (job.priorityActive) status = "Reacting in your current channel first…";
    else status = `${job.completed} of ${job.total} conversations finished`;

    if (channelWaits.length && !job.stopped) {
      status += `\n${channelWaits.length === 1 ? "A channel is" : `${channelWaits.length} channels are`} waiting to retry · ${Math.ceil(Math.min(...channelWaits) / 1000)}s`;
    } else if (job.pendingRequests && !job.stopped) {
      status += `\nWaiting on Discord · ${job.pendingRequests} in flight`;
    }
    const sections = [{
      type: "text",
      text: `${status}\n${job.applied} reacted · ${job.existing} already reacted · ${job.skipped} messages skipped`,
    }];
    if (canTrack) sections.push(trackSwitch(job.tracking, enabled => {
      if (job.stopped || activeJob !== job) return;
      const wasTracking = job.tracking;
      job.tracking = enabled;
      if (!enabled) clearJumps(job);
      if (enabled && !wasTracking && job.latest && job.latest !== job.lastJump) void trackMessage(job, job.latest);
      showProgress(job, true);
    }));
    job.panel?.update({ sections });
  }

  function matchingReaction(message, emoji) {
    return message.reactions?.find(reaction => emoji.id
      ? reaction.emoji?.id === emoji.id
      : !reaction.emoji?.id && typeof reaction.emoji?.name === "string" &&
        emojiText(reaction.emoji.name) === emojiText(emoji.name));
  }

  async function reactToMessage(job, channel, message) {
    if (!snowflake(message?.id) || (message.channel_id && message.channel_id !== channel.id)) {
      job.skipped += 1;
      return;
    }
    const reaction = matchingReaction(message, job.emoji);
    if (reaction?.me) {
      job.existing += 1;
      return;
    }
    const result = await request(job, "put",
      `/channels/${channel.id}/messages/${message.id}/reactions/${job.emoji.path}/@me`, channel, Boolean(reaction));
    if (!result) {
      if (!job.stopped && !channel.unavailable) job.skipped += 1;
      return;
    }
    if (result.ok) {
      job.applied += 1;
      job.latest = { channelId: channel.id, messageId: message.id };
      showProgress(job);
      const jump = trackMessage(job, job.latest);
      if (jump && job.jumps.length >= maxQueuedJumps) await jump;
      return;
    }

    let code;
    try { code = result.json()?.code; } catch { /* A response may have no body. */ }
    if (code === 10014) throw new Error("Discord does not recognize this emoji for reactions.");
    if (code === 50083 || code === 10003 || code === 50001 || (result.status === 403 && reaction)) {
      markUnavailable(job, channel);
      return;
    }
    if (result.status === 403) channel.joinExistingOnly = true;
    else if (result.status !== 400 && result.status !== 404) {
      throw new Error(`Discord rejected a reaction (HTTP ${result.status}).`);
    }
    job.skipped += 1;
    showProgress(job);
  }

  async function reactInChannel(job, channelId) {
    const limit = 100;
    const channel = {
      id: channelId, cooldown: 0, nextReaction: 0, spacing: initialChannelSpacingMs, successes: 0,
      inFlight: 0, writeWaiters: new Set(),
    };
    let before;
    while (!job.stopped && !channel.unavailable) {
      const response = await request(job, "get",
        `/channels/${channelId}/messages?limit=${limit}${before ? `&before=${before}` : ""}`, channel);
      if (!response || job.stopped) return;
      if (response.status === 400 || response.status === 403 || response.status === 404) {
        job.unavailable += 1;
        return;
      }
      if (!response.ok) throw new Error(`Could not read conversation history (HTTP ${response.status}).`);
      const messages = response.json();
      if (!Array.isArray(messages)) throw new Error("Discord returned an unexpected message list.");

      let nextMessage = 0;
      async function reactWorker() {
        try {
          while (!job.stopped && !channel.unavailable && nextMessage < messages.length) {
            const message = messages[nextMessage++];
            await reactToMessage(job, channel, message);
          }
        } catch (error) {
          fail(job, error);
        }
      }

      await Promise.all(Array.from({ length: Math.min(maxReactionWorkers, messages.length) }, reactWorker));
      if (job.stopped || channel.unavailable) return;

      if (messages.length < limit) return;
      const next = messages.at(-1)?.id;
      if (!snowflake(next) || (before && BigInt(next) >= BigInt(before))) {
        job.unavailable += 1;
        return;
      }
      before = next;
    }
  }

  async function run(job) {
    try {
      job.panel = phoenix.ui.showFloatingPanel({
        title: `Reacting with ${job.emoji.label}`,
        sections: [],
        header: [{ type: "button", label: "Stop", onPress: () => { stop(job); showProgress(job, true); } }],
        onClose: () => stop(job),
      });
      showProgress(job, true);
      const guild = `/guilds/${job.guildId}`;
      const channels = await request(job, "get", `${guild}/channels`);
      if (job.stopped) return;
      if (!channels?.ok) throw new Error(`Could not list server channels (HTTP ${channels?.status}).`);
      const base = channels.json();
      if (!Array.isArray(base)) throw new Error("Discord returned an unexpected channel list.");
      const activeThreads = await request(job, "get", `${guild}/threads/active`);
      if (job.stopped) return;
      const threads = activeThreads?.ok ? activeThreads.json()?.threads : undefined;
      if (!Array.isArray(threads)) job.threadsMissing = true;

      const ids = [...new Set(base.concat(threads ?? []).filter(channel =>
        snowflake(channel?.id) && channelTypes.has(channel.type) && !channel.thread_metadata?.archived &&
        (!channel.guild_id || channel.guild_id === job.guildId)).map(channel => channel.id))];
      job.total = ids.length;
      const priorityIndex = ids.indexOf(job.firstChannelId);
      if (priorityIndex !== -1) {
        const [priorityChannel] = ids.splice(priorityIndex, 1);
        job.priorityActive = true;
        showProgress(job, true);
        await reactInChannel(job, priorityChannel);
        job.priorityActive = false;
        if (job.stopped) return;
        job.completed += 1;
        showProgress(job, true);
      }
      let next = 0;

      async function worker() {
        try {
          while (!job.stopped && next < ids.length) {
            const id = ids[next++];
            await reactInChannel(job, id);
            if (!job.stopped) job.completed += 1;
            showProgress(job);
          }
        } catch (error) {
          fail(job, error);
        }
      }

      await Promise.all(Array.from({ length: Math.min(maxChannelWorkers, ids.length) }, worker));
      if (!job.stopped && job.following) {
        job.finishingTrack = true;
        showProgress(job, true);
        await job.following;
      }
    } catch (error) {
      job.error ??= error.message || "Could not start reacting.";
    } finally {
      const status = job.error || (job.stopped ? "Stopped." : "Finished.");
      stop(job);
      if (activeJob === job) activeJob = undefined;
      job.panel?.close();
      const skips = job.unavailable ? ` ${job.unavailable} unavailable conversations.` : "";
      const threads = job.threadsMissing ? " Discord did not return active threads." : "";
      phoenix.ui.toast(`${status} ${job.applied} reacted, ${job.existing} already reacted, ${job.skipped} skipped.${skips}${threads}`);
    }
  }

  function pickerSections(state) {
    const sections = [{ type: "text", text: "Choose a reaction for the server’s accessible message history." }];
    sections.push({
      type: "buttons",
      buttons: commonEmoji.map(emoji => ({
        label: emoji,
        onPress() {
          state.emoji = emoji;
          state.selected = "";
          drawPicker(state);
        },
      })),
    }, {
      type: "field",
      title: "Emoji",
      description: "Paste a Unicode emoji or a custom Discord emoji.",
      value: state.emoji,
      onInput(value) { state.emoji = value; },
    });
    if (state.guildEmoji.length) {
      sections.push({
        type: "select",
        title: "Server emoji",
        value: state.selected,
        options: [{ label: "Choose a server emoji", value: "" }, ...state.guildEmoji.map(emoji => ({
          label: `:${emoji.name}:`, value: `${emoji.name}:${emoji.id}`,
        }))],
        onChange(value) {
          state.selected = value;
          if (value) state.emoji = value;
          drawPicker(state);
        },
      });
    }
    if (canTrack) sections.push(trackSwitch(state.tracking, enabled => { state.tracking = enabled; }));
    sections.push({ type: "buttons", buttons: [{
      label: "Start reacting",
      primary: true,
      onPress() {
        if (picker !== state || activeJob) return;
        const emoji = parseEmoji(state.emoji, state.guildEmoji);
        if (!emoji) {
          phoenix.ui.toast("Choose or paste one emoji.");
          return;
        }
        const here = phoenix.here?.();
        let firstChannelId;
        if (here?.guildId === state.guildId) firstChannelId = here.channelId;
        else if (!here?.channelId || here.channelId === state.channelId) firstChannelId = state.channelId;
        closePicker();
        const job = {
          guildId: state.guildId, firstChannelId, emoji, applied: 0, existing: 0, skipped: 0, unavailable: 0,
          completed: 0, cooldown: 0, nextRequest: 0, nextUpdate: 0, waiters: new Set(),
          tracking: state.tracking, jumps: [], nextJump: 0, pendingRequests: 0, limitedChannels: new Set(),
        };
        activeJob = job;
        void run(job);
      },
    }] });
    return sections;
  }

  function drawPicker(state) {
    if (picker === state) state.panel.update({ sections: pickerSections(state) });
  }

  async function openPicker(guildId, channelId) {
    if (!snowflake(guildId)) return;
    if (activeJob) {
      phoenix.ui.toast("A server reaction job is already running.");
      return;
    }

    closePicker();
    const state = { guildId, channelId, emoji: "", selected: "", guildEmoji: [], tracking: false };
    state.panel = phoenix.ui.showFloatingPanel({
      title: "React to server",
      width: 420,
      sections: pickerSections(state),
      onClose() { if (picker === state) picker = undefined; },
    });
    picker = state;
    try {
      const response = await phoenix.discord.get(`/guilds/${guildId}/emojis`);
      if (picker !== state || !response.ok) return;
      const emojis = response.json();
      if (!Array.isArray(emojis)) return;
      state.guildEmoji = emojis.filter(emoji => snowflake(emoji?.id) && /^\w{2,32}$/.test(emoji.name) && emoji.available !== false);
      drawPicker(state);
    } catch { /* The Unicode and paste controls remain usable. */ }
  }

  async function openFromChannel(ctx) {
    const currentSession = session;
    if (!snowflake(ctx.channelId)) {
      ctx.reply("Run /serverreact in a server channel.");
      return;
    }
    if (activeJob) {
      phoenix.ui.toast("A server reaction job is already running.");
      return;
    }

    const here = phoenix.here?.();
    let guildId = here?.channelId === ctx.channelId ? here.guildId : undefined;
    if (!snowflake(guildId)) {
      const response = await phoenix.discord.get(`/channels/${ctx.channelId}`);
      if (currentSession !== session) return;
      if (!response.ok) throw new Error("Sunbird could not look up this channel’s server.");
      guildId = response.json()?.guild_id;
    }
    if (!snowflake(guildId)) {
      ctx.reply("Run /serverreact in a server channel.");
      return;
    }
    await openPicker(guildId, ctx.channelId);
  }

  phoenix.commands.register({
    name: "serverreact",
    description: "Open the reaction chooser for the current server",
    execute(_args, ctx) {
      void openFromChannel(ctx).catch(error => phoenix.ui.toast(error.message || "Could not open the reaction chooser."));
    },
  });

  if (typeof phoenix.ui.addMenuAction === "function") {
    try {
      phoenix.ui.addMenuAction({
        target: "guild",
        label: "React",
        children: [{
          label: "Choose emoji…",
          onPress(ctx) {
            void openPicker(ctx.guildId ?? ctx.id).catch(() => phoenix.ui.toast("Could not open the reaction chooser."));
          },
        }, {
          label: "Stop reacting",
          visible: ctx => Boolean(activeJob && activeJob.guildId === (ctx.guildId ?? ctx.id)),
          onPress(ctx) {
            if (activeJob?.guildId === (ctx.guildId ?? ctx.id)) {
              stop(activeJob);
              showProgress(activeJob, true);
            }
          },
        }],
      });
    } catch {
      phoenix.log.warn("Server React could not register its server menu. Use /serverreact in a server channel.");
    }
  }
})();
