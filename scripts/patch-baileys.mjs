#!/usr/bin/env node
/**
 * Corrige bug conhecido do Baileys 6.7.16 ao reenviar mensagens (retry receipt)
 * para dispositivos próprios ou contatos que usam endereço @lid:
 * - Preserva `server` ('lid' vs 's.whatsapp.net') no `participant` do retry
 * - Reconhece `me.lid` como dispositivo próprio (`meJids` com `deviceSentMessage`)
 * Sem isso, o WhatsApp Web/Desktop fica preso em "Aguardando mensagem. Essa ação pode levar alguns instantes."
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const baileySocketDir = path.resolve(
  __dirname,
  '..',
  'node_modules',
  '@whiskeysockets',
  'baileys',
  'lib',
  'Socket'
);
const targetFile = path.join(baileySocketDir, 'messages-send.js');
const recvFile = path.join(baileySocketDir, 'messages-recv.js');
const socketFile = path.join(baileySocketDir, 'socket.js');
const processMsgFile = path.resolve(
  __dirname,
  '..',
  'node_modules',
  '@whiskeysockets',
  'baileys',
  'lib',
  'Utils',
  'process-message.js'
);
const authStateFile = path.resolve(
  __dirname,
  '..',
  'node_modules',
  '@whiskeysockets',
  'baileys',
  'lib',
  'Utils',
  'use-multi-file-auth-state.js'
);

if (!fs.existsSync(targetFile)) {
  console.log('ℹ️  Baileys não encontrado em node_modules; pulando patch.');
  process.exit(0);
}

let src = fs.readFileSync(targetFile, 'utf8');

if (src.includes('/* GUARDIAO_LID_RETRY_FIX */')) {
  console.log('✅ Patch Baileys @lid retry já aplicado.');
} else {
  const oldParticipantBlock = `            const { user, device } = jidDecode(participant.jid);
            devices.push({ user, device });`;

  const newParticipantBlock = `            /* GUARDIAO_LID_RETRY_FIX */
            const { user, device, server: participantServer } = jidDecode(participant.jid);
            devices.push({ user, device, server: participantServer });`;

  const oldLoopBlock = `                const { user: meUser } = jidDecode(meId);
                if (!participant) {
                    devices.push({ user });
                    if (user !== meUser) {
                        devices.push({ user: meUser });
                    }
                    if (additionalAttributes?.['category'] !== 'peer') {
                        const additionalDevices = await getUSyncDevices([meId, jid], !!useUserDevicesCache, true);
                        devices.push(...additionalDevices);
                    }
                }
                const allJids = [];
                const meJids = [];
                const otherJids = [];
                for (const { user, device } of devices) {
                    const isMe = user === meUser;
                    const jid = jidEncode(isMe && isLid ? authState.creds?.me?.lid.split(':')[0] || user : user, isLid ? 'lid' : 's.whatsapp.net', device);`;

  const newLoopBlock = `                const { user: meUser } = jidDecode(meId);
                const meLidUser = authState.creds?.me?.lid ? jidDecode(authState.creds.me.lid)?.user : undefined;
                if (!participant) {
                    devices.push({ user });
                    if (user !== meUser) {
                        devices.push({ user: meUser });
                    }
                    if (additionalAttributes?.['category'] !== 'peer') {
                        const additionalDevices = await getUSyncDevices([meId, jid], !!useUserDevicesCache, true);
                        devices.push(...additionalDevices);
                    }
                }
                const allJids = [];
                const meJids = [];
                const otherJids = [];
                for (const { user, device, server: devServer } of devices) {
                    const isMe = user === meUser || (Boolean(meLidUser) && user === meLidUser);
                    const targetServer = devServer || (isLid ? 'lid' : 's.whatsapp.net');
                    const targetUser = isMe && targetServer === 'lid' ? (meLidUser || user) : (isMe ? meUser : user);
                    const jid = jidEncode(targetUser, targetServer, device);`;

  if (!src.includes(oldParticipantBlock) || !src.includes(oldLoopBlock)) {
    console.error('❌ Estrutura inesperada em messages-send.js ao aplicar patch @lid.');
    process.exit(1);
  }

  src = src.replace(oldParticipantBlock, newParticipantBlock).replace(oldLoopBlock, newLoopBlock);
  fs.writeFileSync(targetFile, src, 'utf8');
  console.log('✅ Patch Baileys @lid retry aplicado com sucesso.');
}

if (src.includes('/* GUARDIAO_ASSERT_SESSIONS_FIX */')) {
  console.log('✅ Patch Baileys assertSessions + own-device @lid já aplicado.');
} else {
  const oldOwnTargetServer = `                    const targetServer = devServer || (isLid ? 'lid' : 's.whatsapp.net');`;
  const newOwnTargetServer = `                    /* GUARDIAO_ASSERT_SESSIONS_FIX */
                    const targetServer = devServer || (isMe && meLidUser ? 'lid' : (isLid ? 'lid' : 's.whatsapp.net'));`;

  const oldAssertSessions = `        if (jidsRequiringFetch.length) {
            logger.debug({ jidsRequiringFetch }, 'fetching sessions');
            const result = await query({
                tag: 'iq',
                attrs: {
                    xmlns: 'encrypt',
                    type: 'get',
                    to: S_WHATSAPP_NET
                },
                content: [
                    {
                        tag: 'key',
                        attrs: {},
                        content: jidsRequiringFetch.map(jid => ({
                            tag: 'user',
                            attrs: { jid }
                        }))
                    }
                ]
            });
            await parseAndInjectE2ESessions(result, signalRepository);
            didFetchNewSession = true;
        }`;

  const newAssertSessions = `        if (jidsRequiringFetch.length) {
            logger.debug({ jidsRequiringFetch }, 'fetching sessions');
            const fetchBatch = async (batchJids) => {
                const result = await query({
                    tag: 'iq',
                    attrs: {
                        xmlns: 'encrypt',
                        type: 'get',
                        to: S_WHATSAPP_NET
                    },
                    content: [
                        {
                            tag: 'key',
                            attrs: {},
                            content: batchJids.map(jid => ({
                                tag: 'user',
                                attrs: { jid }
                            }))
                        }
                    ]
                });
                await parseAndInjectE2ESessions(result, signalRepository);
            };
            try {
                await fetchBatch(jidsRequiringFetch);
                didFetchNewSession = true;
            } catch (batchErr) {
                logger.warn({
                    jidsRequiringFetch,
                    err: batchErr?.message || String(batchErr),
                    data: batchErr?.data,
                    output: batchErr?.output?.payload
                }, 'assertSessions batch failed; retrying per-jid');
                let fetchedAny = false;
                let lastErr = batchErr;
                const meUserLocal = authState.creds?.me?.id ? jidDecode(authState.creds.me.id)?.user : undefined;
                const meLidLocal = authState.creds?.me?.lid ? jidDecode(authState.creds.me.lid)?.user : undefined;
                for (const singleJid of jidsRequiringFetch) {
                    try {
                        await fetchBatch([singleJid]);
                        fetchedAny = true;
                    } catch (singleErr) {
                        const dec = jidDecode(singleJid);
                        const isOwnPn = Boolean(meUserLocal && meLidLocal && dec?.user === meUserLocal && dec?.server === 's.whatsapp.net');
                        if (isOwnPn) {
                            const lidAlt = jidEncode(meLidLocal, 'lid', dec.device);
                            try {
                                await fetchBatch([lidAlt]);
                                fetchedAny = true;
                                logger.info({ from: singleJid, to: lidAlt }, 'assertSessions recovered own device via @lid');
                                continue;
                            } catch (lidErr) {
                                logger.warn({ jid: lidAlt, err: lidErr?.message || String(lidErr) }, 'assertSessions @lid fallback failed');
                            }
                        }
                        lastErr = singleErr;
                        logger.warn({
                            jid: singleJid,
                            err: singleErr?.message || String(singleErr),
                            data: singleErr?.data
                        }, 'assertSessions failed for single jid');
                    }
                }
                if (fetchedAny) {
                    didFetchNewSession = true;
                } else if (jidsRequiringFetch.length === 1) {
                    throw lastErr;
                }
            }
        }`;

  const oldCreateNodes = `        const nodes = await Promise.all(patched.map(async (patchedMessageWithJid) => {
            const { recipientJid: jid, ...patchedMessage } = patchedMessageWithJid;
            if (!jid) {
                return {};
            }
            const bytes = encodeWAMessage(patchedMessage);
            const { type, ciphertext } = await signalRepository.encryptMessage({ jid, data: bytes });
            if (type === 'pkmsg') {
                shouldIncludeDeviceIdentity = true;
            }
            const node = {
                tag: 'to',
                attrs: { jid },
                content: [
                    {
                        tag: 'enc',
                        attrs: {
                            v: '2',
                            type,
                            ...(extraAttrs || {})
                        },
                        content: ciphertext
                    }
                ]
            };
            return node;
        }));
        return { nodes, shouldIncludeDeviceIdentity };`;

  const newCreateNodes = `        const rawNodes = await Promise.all(patched.map(async (patchedMessageWithJid) => {
            const { recipientJid: jid, ...patchedMessage } = patchedMessageWithJid;
            if (!jid) {
                return null;
            }
            try {
                const bytes = encodeWAMessage(patchedMessage);
                const { type, ciphertext } = await signalRepository.encryptMessage({ jid, data: bytes });
                if (type === 'pkmsg') {
                    shouldIncludeDeviceIdentity = true;
                }
                const node = {
                    tag: 'to',
                    attrs: { jid },
                    content: [
                        {
                            tag: 'enc',
                            attrs: {
                                v: '2',
                                type,
                                ...(extraAttrs || {})
                            },
                            content: ciphertext
                        }
                    ]
                };
                return node;
            } catch (encErr) {
                logger.warn({ jid, err: encErr?.message || String(encErr) }, 'skipping participant without valid Signal session');
                return null;
            }
        }));
        const nodes = rawNodes.filter(Boolean);
        return { nodes, shouldIncludeDeviceIdentity };`;

  const oldOtherCheck = `                participants.push(...meNodes);
                participants.push(...otherNodes);`;
  const newOtherCheck = `                if (otherJids.length > 0 && otherNodes.length === 0) {
                    throw new Boom('Não foi possível criptografar a mensagem para nenhum dispositivo do destinatário.');
                }
                participants.push(...meNodes);
                participants.push(...otherNodes);`;

  if (
    !src.includes(oldOwnTargetServer) ||
    !src.includes(oldAssertSessions) ||
    !src.includes(oldCreateNodes) ||
    !src.includes(oldOtherCheck)
  ) {
    console.error('❌ Estrutura inesperada em messages-send.js ao aplicar patch assertSessions.');
    process.exit(1);
  }

  src = src
    .replace(oldOwnTargetServer, newOwnTargetServer)
    .replace(oldAssertSessions, newAssertSessions)
    .replace(oldCreateNodes, newCreateNodes)
    .replace(oldOtherCheck, newOtherCheck);
  fs.writeFileSync(targetFile, src, 'utf8');
  console.log('✅ Patch Baileys assertSessions + own-device @lid aplicado com sucesso.');
}

if (fs.existsSync(recvFile)) {
  let recvSrc = fs.readFileSync(recvFile, 'utf8');
  if (recvSrc.includes('/* GUARDIAO_RETRY_KEYS_FIX */')) {
    console.log('✅ Patch Baileys forceIncludeKeys já aplicado.');
  } else {
    const oldRetryLine = `                                const encNode = getBinaryNodeChild(node, 'enc');
                                await sendRetryRequest(node, !encNode);`;
    const newRetryLine = `                                /* GUARDIAO_RETRY_KEYS_FIX */
                                const encNode = getBinaryNodeChild(node, 'enc');
                                const stubReason = String(msg?.messageStubParameters?.[0] || '');
                                const missingSession = /no (matching )?session/i.test(stubReason);
                                await sendRetryRequest(node, !encNode || missingSession);`;
    if (!recvSrc.includes(oldRetryLine)) {
      console.error('❌ Estrutura inesperada em messages-recv.js ao aplicar patch forceIncludeKeys.');
      process.exit(1);
    }
    recvSrc = recvSrc.replace(oldRetryLine, newRetryLine);
    fs.writeFileSync(recvFile, recvSrc, 'utf8');
    console.log('✅ Patch Baileys forceIncludeKeys aplicado com sucesso.');
  }

  if (recvSrc.includes('/* GUARDIAO_OFFLINE_QUEUE_FIX */')) {
    console.log('✅ Patch Baileys offlineNodeProcessor já aplicado.');
  } else {
    const oldOfflineBlock = `            const promise = async () => {
                while (nodes.length && ws.isOpen) {
                    const { type, node } = nodes.shift();
                    const nodeProcessor = nodeProcessorMap.get(type);
                    if (!nodeProcessor) {
                        onUnexpectedError(new Error(\`unknown offline node type: \${type}\`), 'processing offline node');
                        continue;
                    }
                    await nodeProcessor(node);
                }
                isProcessing = false;
            };`;
    const newOfflineBlock = `            /* GUARDIAO_OFFLINE_QUEUE_FIX */
            const promise = async () => {
                try {
                    while (nodes.length && ws.isOpen) {
                        const { type, node } = nodes.shift();
                        const nodeProcessor = nodeProcessorMap.get(type);
                        if (!nodeProcessor) {
                            onUnexpectedError(new Error(\`unknown offline node type: \${type}\`), 'processing offline node');
                            continue;
                        }
                        try {
                            await nodeProcessor(node);
                        } catch (nodeErr) {
                            onUnexpectedError(nodeErr, \`processing offline \${type}\`);
                        }
                    }
                } finally {
                    isProcessing = false;
                }
            };`;
    if (!recvSrc.includes(oldOfflineBlock)) {
      console.error('❌ Estrutura inesperada em messages-recv.js ao aplicar patch offlineNodeProcessor.');
      process.exit(1);
    }
    recvSrc = recvSrc.replace(oldOfflineBlock, newOfflineBlock);
    fs.writeFileSync(recvFile, recvSrc, 'utf8');
    console.log('✅ Patch Baileys offlineNodeProcessor aplicado com sucesso.');
  }
}

if (fs.existsSync(socketFile)) {
  let sockSrc = fs.readFileSync(socketFile, 'utf8');
  if (sockSrc.includes('/* GUARDIAO_OFFLINE_BATCH_FIX */')) {
    console.log('✅ Patch Baileys offline_batch + buffer timeout já aplicado.');
  } else {
    const oldOfflinePreview = `    ws.on('CB:ib,,offline_preview', (node) => {
        logger.info('offline preview received', JSON.stringify(node));
        sendNode({
            tag: 'ib',
            attrs: {},
            content: [{ tag: 'offline_batch', attrs: { count: '100' } }]
        });
    });`;
    const newOfflinePreview = `    /* GUARDIAO_OFFLINE_BATCH_FIX */
    let offlineBufferGuardTimer;
    ws.on('CB:ib,,offline_preview', (node) => {
        logger.info('offline preview received', JSON.stringify(node));
        const preview = getBinaryNodeChild(node, 'offline_preview');
        const attrs = preview?.attrs || {};
        const total =
            (+(attrs.message || 0)) +
            (+(attrs.receipt || 0)) +
            (+(attrs.notification || 0)) +
            (+(attrs.call || 0)) +
            (+(attrs.app_data_changes || 0));
        const batchCount = String(Math.min(Math.max(total + 50, 500), 2500));
        sendNode({
            tag: 'ib',
            attrs: {},
            content: [{ tag: 'offline_batch', attrs: { count: batchCount } }]
        });
    });`;

    const oldBufferFlush = `    process.nextTick(() => {
        if (creds.me?.id) {
            // start buffering important events
            // if we're logged in
            ev.buffer();
            didStartBuffer = true;
        }
        ev.emit('connection.update', { connection: 'connecting', receivedPendingNotifications: false, qr: undefined });
    });
    // called when all offline notifs are handled
    ws.on('CB:ib,,offline', (node) => {
        const child = getBinaryNodeChild(node, 'offline');
        const offlineNotifs = +(child?.attrs.count || 0);
        logger.info(\`handled \${offlineNotifs} offline messages/notifications\`);
        if (didStartBuffer) {
            ev.flush();
            logger.trace('flushed events for initial buffer');
        }
        ev.emit('connection.update', { receivedPendingNotifications: true });
    });`;

    const newBufferFlush = `    process.nextTick(() => {
        if (creds.me?.id) {
            // start buffering important events
            // if we're logged in
            ev.buffer();
            didStartBuffer = true;
            offlineBufferGuardTimer = setTimeout(() => {
                if (didStartBuffer) {
                    didStartBuffer = false;
                    logger.warn('Timeout aguardando CB:ib,,offline; liberando buffer de eventos');
                    ev.flush();
                }
            }, 12000);
        }
        ev.emit('connection.update', { connection: 'connecting', receivedPendingNotifications: false, qr: undefined });
    });
    // called when all offline notifs are handled
    ws.on('CB:ib,,offline', (node) => {
        if (offlineBufferGuardTimer) {
            clearTimeout(offlineBufferGuardTimer);
            offlineBufferGuardTimer = undefined;
        }
        const child = getBinaryNodeChild(node, 'offline');
        const offlineNotifs = +(child?.attrs.count || 0);
        logger.info(\`handled \${offlineNotifs} offline messages/notifications\`);
        if (didStartBuffer) {
            didStartBuffer = false;
            ev.flush();
            logger.trace('flushed events for initial buffer');
        }
        ev.emit('connection.update', { receivedPendingNotifications: true });
    });`;

    if (!sockSrc.includes(oldOfflinePreview) || !sockSrc.includes(oldBufferFlush)) {
      console.error('❌ Estrutura inesperada em socket.js ao aplicar patch offline_batch.');
      process.exit(1);
    }
    sockSrc = sockSrc.replace(oldOfflinePreview, newOfflinePreview).replace(oldBufferFlush, newBufferFlush);
    fs.writeFileSync(socketFile, sockSrc, 'utf8');
    console.log('✅ Patch Baileys offline_batch + buffer timeout aplicado com sucesso.');
  }
}

if (fs.existsSync(processMsgFile)) {
  let pmSrc = fs.readFileSync(processMsgFile, 'utf8');
  if (pmSrc.includes('/* GUARDIAO_PDO_NULL_FIX */')) {
    console.log('✅ Patch Baileys process-message null stanzaId já aplicado.');
  } else {
    const oldDel = `placeholderResendCache?.del(response.stanzaId);`;
    const newDel = `/* GUARDIAO_PDO_NULL_FIX */ if (response.stanzaId) placeholderResendCache?.del(response.stanzaId);`;
    if (!pmSrc.includes(oldDel)) {
      console.error('❌ Estrutura inesperada em process-message.js ao aplicar patch PDO null.');
      process.exit(1);
    }
    pmSrc = pmSrc.replace(oldDel, newDel);
    fs.writeFileSync(processMsgFile, pmSrc, 'utf8');
    console.log('✅ Patch Baileys process-message null stanzaId aplicado com sucesso.');
  }
}

if (fs.existsSync(authStateFile)) {
  let authSrc = fs.readFileSync(authStateFile, 'utf8');
  if (authSrc.includes('/* GUARDIAO_WIN_CASE_KEY_FIX */')) {
    console.log('✅ Patch Baileys app-state-sync-key hex (Windows case-insensitive) já aplicado.');
  } else {
    const oldGet = `                        let value = await readData(\`\${type}-\${id}.json\`);`;
    const newGet = `                        /* GUARDIAO_WIN_CASE_KEY_FIX */
                        let value = null;
                        if (type === 'app-state-sync-key') {
                            const hexId = Buffer.from(id, 'base64').toString('hex');
                            value = await readData(\`\${type}-hex-\${hexId}.json\`);
                            if (!value) value = await readData(\`\${type}-\${id}.json\`);
                        } else {
                            value = await readData(\`\${type}-\${id}.json\`);
                        }`;
    const oldSet = `                            const file = \`\${category}-\${id}.json\`;`;
    const newSet = `                            const file = category === 'app-state-sync-key'
                                ? \`\${category}-hex-\${Buffer.from(id, 'base64').toString('hex')}.json\`
                                : \`\${category}-\${id}.json\`;`;
    if (!authSrc.includes(oldGet) || !authSrc.includes(oldSet)) {
      console.error('❌ Estrutura inesperada em use-multi-file-auth-state.js ao aplicar patch hex.');
      process.exit(1);
    }
    authSrc = authSrc.replace(oldGet, newGet).replace(oldSet, newSet);
    fs.writeFileSync(authStateFile, authSrc, 'utf8');
    console.log('✅ Patch Baileys app-state-sync-key hex (Windows case-insensitive) aplicado com sucesso.');
  }
}
