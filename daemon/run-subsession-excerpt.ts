// Extracted from daemon/run.ts: sub-session lifecycle & local IPC dispatch
// Part 1: startSubSession, subSessionAgents, onSubSessionTurnEnd (lines 1057-1153)

    /** When each session started its sub-sessions, in the last hour (SUB_SESSION_STARTS_PER_HOUR). */
    const subSessionStarts = new Map<string, number[]>()
    const startSubSession = async (parentId: string, request: StartSubSessionRequest): Promise<{ id: string; title: string; harness: string; permissionMode: string }> => {
        const parent = registry.info(parentId)
        if (!parent) throw new Error('This session is not known here.')
        if (parent.parentId) throw new Error('A sub-session cannot open sub-sessions of its own.')
        const task = typeof request?.task === 'string' ? request.task.trim() : ''
        if (!task) throw new Error('The task is empty.')
        if (task.length > MAX_SESSION_MESSAGE_CHARS) throw new Error(`A task is at most ${MAX_SESSION_MESSAGE_CHARS} characters.`)
        const installed = (await detectHarnesses()).filter((h) => h.installed).map((h) => h.id)
        const harness = installed.find((id) => id === String(request.harness ?? '').trim().toLowerCase())
        if (!harness) throw new Error(`No agent "${String(request.harness ?? '')}" on this machine. Installed: ${installed.join(', ') || 'none'} (sub_session_agents lists them, with their models).`)
        const running = registry.subSessionsOf(parentId).filter((id) => registry.info(id)?.status !== 'ended')
        if (running.length >= MAX_RUNNING_SUB_SESSIONS) throw new Error(`${MAX_RUNNING_SUB_SESSIONS} sub-sessions of this session already run: wait for one to end, or message one with more work.`)
        const lastHour = (subSessionStarts.get(parentId) ?? []).filter((at) => at > Date.now() - 3_600_000)
        if (lastHour.length >= SUB_SESSION_STARTS_PER_HOUR) throw new Error(`This session started ${SUB_SESSION_STARTS_PER_HOUR} sub-sessions in the last hour: message one that runs, or wait.`)
        subSessionStarts.set(parentId, [...lastHour, Date.now()])
        const requestedModel = typeof request.model === 'string' && request.model.trim() ? request.model.trim() : undefined
        const requestedEffort = typeof request.effort === 'string' && request.effort.trim() ? request.effort.trim() : undefined
        const requestedMode = typeof request.mode === 'string' && request.mode.trim() ? request.mode.trim() : undefined
        const agentDefaults = readAgentLaunchPolicy().agentDefaults
        const childModes = registry.latestModes(harness)
        const picked = pickSubSessionMode(
            { harness: parent.harness, permissionMode: parent.permissionMode, modes: parent.modes },
            harness,
            childModes,
            requestedMode,
            { agentDefaults },
        )
        if (!picked.ok) throw new Error(picked.reason)
        const permissionMode = picked.mode
        const model = requestedModel ?? agentDefaults?.[harness]?.model
        const effort = requestedEffort ?? agentDefaults?.[harness]?.effort
        const childId = await startProcess(harness, parent.cwd, randomUUID(), await profileFor(parent.projectId), [], undefined, model, undefined, false, modeRestartEnv(harness, permissionMode))
        registry.setPreferences(childId, { permissionMode, model, effort })
        if (parent.projectId) registry.setProject(childId, parent.projectId)
        registry.setParent(childId, parentId)
        const asked = typeof request.title === 'string' ? request.title.trim() : ''
        // "Lead › Codex"; under a parent with no title yet, "Codex sub-session".
        const agentName = AGENT_NAMES[harness] ?? harness
        const parentTitle = parent.title?.trim()
        registry.rename(childId, asked || (parentTitle ? `${parentTitle} › ${agentName}` : `${agentName} sub-session`))
        sayMemoryInUse(childId)
        if (picked.unavailableSettingsMode) {
            const wantedLabel = modeDisplayName(harness, picked.unavailableSettingsMode)
            const chosenLabel = modeDisplayName(harness, permissionMode, childModes)
            const thisMachine = (await readSettings()).machineName || machineName()
            registry.record(childId, { role: 'session', content: createEnvelope('agent', { t: 'service', text: defaultModeFallbackNotice(wantedLabel, thisMachine, chosenLabel) }) as never })
        }
        registry.enqueue(childId, () => ({ id: randomUUID(), text: subSessionMessageText(parent, task), createdAt: Date.now(), fromSessionId: parentId }), { evenEnded: true })
        gate.delivered(parentId, childId, false)
        logger.debug(`[DAEMON] session ${parentId} opened sub-session ${childId} (${harness}, ${permissionMode})`)
        return { id: childId, title: sessionTitle(registry.info(childId)!), harness, permissionMode }
    }

    /** The agents installed here that a sub-session can run, with their modes, models and levels (sub_session_agents). */
    const subSessionAgents = async (): Promise<SubSessionAgent[]> => {
        const installed = (await detectHarnesses()).filter((h) => h.installed).map((h) => h.id)
        return Promise.all(installed.map(async (harness) => {
            const { models, defaultModel } = await handlers['harness.models']({ harness }, 'local').catch(() => ({ models: [], defaultModel: undefined }))
            const { efforts } = await handlers['agent.efforts']({ harness }, 'local').catch(() => ({ efforts: [] }))
            const modes = registry.latestModes(harness).map((m) => ({
                id: m.id,
                name: m.name,
                tier: m.tier,
                ...(m.auto ? { auto: true as const } : {}),
            }))
            return { harness, name: AGENT_NAMES[harness] ?? harness, modes, models: models.map((m) => ({ id: m.id, ...(m.label ? { label: m.label } : {}) })), ...(defaultModel ? { defaultModel } : {}), efforts: efforts.map((e) => e.value) }
        }))
    }

    // A sub-session's turn ended: its last reply goes to its parent, as a message from it (not the
    // user's), into the parent's turn or its queue; one asleep is woken for it. Carries structured
    // meta.subSessionReply and prefixChars covering header + lead sentence (protocol 0.126.0).
    registry.onSubSessionTurnEnd = (childId, status, reply) => {
        const child = registry.info(childId)
        const parent = child?.parentId ? registry.info(child.parentId) : undefined
        if (!child || !parent) return
        const result = subSessionResult(status, reply, MAX_SESSION_MESSAGE_CHARS)
        const gated = gate.message(childId, parent, result.text)
        if (!('go' in gated)) {
            logger.debug(`[DAEMON] sub-session ${childId}'s reply to ${parent.id} waits on a card`)
            return
        }
        const { sent } = registry.enqueue(parent.id, () => ({
            id: randomUUID(),
            text: sessionMessageText(child, result.text),
            createdAt: Date.now(),
            fromSessionId: childId,
            subSessionReply: result.meta,
            subSessionLeadChars: result.leadChars,
        }), { evenEnded: true })
        gate.delivered(childId, parent.id, false)
        if (!sent && registry.queueWait(parent.id) === 'asleep') void inbox.messageWaiting(parent.id)
    }

    // Daemon-initiated account move when a session hits its usage limit and no local app is open (brief §8).

// Part 2: Local control socket dispatch (lines 2076-2160)

            if (sessionId) registry.setSubagents(sessionId, Array.isArray(event?.subagents) ? event.subagents : [])
        })
        socket.on(LOCAL_EVENTS.end, () => {
            if (!sessionId) return
            // The process is ending (stopped, Ctrl-C, an account switch): nothing queued goes into it.
            registry.setStopping(sessionId, true)
            registry.setThinking(sessionId, false)
        })
        // Sessions on this machine message each other through their queues here (sessionMessages.ts).
        // Its project's sessions, and those granted; another project's by name, on a card the first time.
        socket.on(LOCAL_EVENTS.listSessions, (request: ListSessionsRequest | undefined, reply: (r: SessionPeer[] | ListSessionsReply) => void) => {
            if (!sessionId) return reply({ error: 'This session is not connected to AgentBridge.' })
            const all = request?.all === true
            if (typeof request?.project === 'string' && request.project) {
                const projectId = gate.projectNamed(request.project)
                if (!projectId) return reply({ error: `No project named "${request.project}" has sessions on this machine.` })
                const listed = gate.listProject(sessionId, projectId)
                if ('sessions' in listed) return reply({ peers: peersOf(listed.sessions, sessionId, { all }), otherProjects: [] })
                return reply('asked' in listed ? { waiting: waitingLine(listed.asked) } : { error: listed.refused })
            }
            const peers = peersOf(gate.visibleSessions(sessionId), sessionId, { all })
            // A process from before (no withProjects) takes the sessions alone.
            reply(request?.withProjects === true ? { peers, otherProjects: gate.otherProjects(sessionId) } : peers)
        })
        socket.on(LOCAL_EVENTS.messageSession, async (request: MessageSessionRequest, reply: (r: MessageSessionReply) => void) => {
            if (!sessionId) return reply({ ok: false, error: 'This session is not connected to AgentBridge.' })
            try {
                const from = registry.info(sessionId)
                if (!from) throw new Error('This session is not known here.')
                if (typeof request?.text !== 'string' || !request.text.trim()) throw new Error('The message is empty.')
                if (request.text.length > MAX_SESSION_MESSAGE_CHARS) throw new Error(`A message is at most ${MAX_SESSION_MESSAGE_CHARS} characters.`)
                // By title among those it sees; by id any (an id is not guessed): no probing another project's titles.
                const to = String(request.to ?? '').trim()
                const visible = gate.visibleSessions(sessionId)
                const byId = registry.list().find((s) => s.id === to)
                const target = resolvePeer(byId && !visible.some((s) => s.id === byId.id) ? [...visible, byId] : visible, sessionId, to)
                // Across projects without a grant, or past the two sessions' brake: on a card in this session.
                const gated = gate.message(sessionId, target, request.text)
                if ('refused' in gated) throw new Error(gated.refused)
                if ('asked' in gated) {
                    logger.debug(`[DAEMON] session ${sessionId}'s message to ${target.id} waits on a card (${gated.asked.reason ?? 'approval'})`)
                    return reply({ ok: true, to: { id: target.id, title: sessionTitle(target) }, outcome: 'queued', why: gated.asked.reason === 'brake' ? 'brake' : 'approval' })
                }
                // To its own sub-session: told its reply comes back on its own (subSessionMessageText).
                const { sent } = registry.enqueue(target.id, () => ({ id: randomUUID(), text: (target.parentId === from.id ? subSessionMessageText : sessionMessageText)(from, request.text), createdAt: Date.now(), fromSessionId: sessionId }), { evenEnded: true })
                gate.delivered(sessionId, target.id, gated.opensReply)
                let why = sent ? undefined : registry.queueWait(target.id)
                // Asleep: woken for it, and its sender told what that came to, as far as known soon; not
                // by a project open to messages alone (Security, 11-25): it waits for the user.
                if (why === 'asleep' && gated.wakes) why = wakeWait(await Promise.race([inbox.messageWaiting(target.id), new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), WAKE_REPLY_MS))]))
                const outcome = sent ? 'delivered' : why === 'ended' ? 'waiting' : 'queued'
                logger.debug(`[DAEMON] session ${sessionId} messaged session ${target.id}: ${outcome}${why ? ` (${why})` : ''}`)
                reply({ ok: true, to: { id: target.id, title: sessionTitle(target) }, outcome, ...(why && why !== 'ended' ? { why } : {}) })
            } catch (error) {
                reply({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        })
        socket.on(LOCAL_EVENTS.startSubSession, async (request: StartSubSessionRequest, reply: (r: StartSubSessionReply) => void) => {
            if (!sessionId) return reply({ ok: false, error: 'This session is not connected to AgentBridge.' })
            try {
                reply({ ok: true, session: await startSubSession(sessionId, request) })
            } catch (error) {
                reply({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        })
        socket.on(LOCAL_EVENTS.subSessionAgents, async (_request: unknown, reply: (r: SubSessionAgentsReply) => void) => {
            if (!sessionId) return reply({ ok: false, error: 'This session is not connected to AgentBridge.' })
            try {
                reply({ ok: true, agents: await subSessionAgents() })
            } catch (error) {
                reply({ ok: false, error: error instanceof Error ? error.message : String(error) })
            }
        })
        // Memory (projectMemory.ts): the session's project is the one the daemon has for it, never
        // one the session names; the personal memory is read only to sessions.
        const sessionProject = (id: string): { projectId?: string; projectName?: string } => {
            const projectId = registry.info(id)?.projectId ?? undefined
            const project = projectId ? projects.list().find((p) => p.id === projectId && !p.removed) : undefined
            return project ? { projectId: project.id, projectName: project.name } : {}
        }
        socket.on(LOCAL_EVENTS.memoryContext, (_request: unknown, reply: (r: MemoryContextReply) => void) => {
            if (!sessionId) return reply({ ok: false, error: 'This session is not connected to AgentBridge.' })
            const info = registry.info(sessionId)
            if (!info) return reply({ ok: false, error: 'This session is not known here.' })
            try {
