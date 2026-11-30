import NodeCache from '@cacheable/node-cache'
import { Boom } from '@hapi/boom'
import { randomBytes } from 'crypto'
import Long from 'long'
import { proto } from '../../WAProto/index.js'
import { DEFAULT_CACHE_TTLS, KEY_BUNDLE_TYPE, PLACEHOLDER_MAX_AGE_SECONDS, STATUS_EXPIRY_SECONDS } from '../Defaults'
import type {
	CacheStore,
	GroupParticipant,
	MessageReceiptType,
	MessageRelayOptions,
	MessageUserReceipt,
	NewChatMessageCapInfo,
	SocketConfig,
	WACallEvent,
	WAMessage,
	WAMessageKey,
	WAPatchName
} from '../Types'
import { ReachoutTimelockEnforcementType, WAMessageStatus, WAMessageStubType } from '../Types'
import {
	ACCOUNT_RESTRICTED_TEXT,
	aesDecryptCTR,
	aesEncryptGCM,
	cleanMessage,
	Curve,
	decodeMediaRetryNode,
	decodeMessageNode,
	decryptMessageNode,
	delay,
	derivePairingCodeKey,
	encodeBigEndian,
	encodeSignedDeviceIdentity,
	extractAddressingContext,
	extractE2ESessionFromRetryReceipt,
	getCallStatusFromNode,
	getHistoryMsg,
	getNextPreKeys,
	getStatusFromReceiptType,
	handleIdentityChange,
	hkdf,
	MISSING_KEYS_ERROR_TEXT,
	NACK_REASONS,
	NO_MESSAGE_FOUND_ERROR_TEXT,
	type PreparedMessageRetry,
	SERVER_ERROR_CODES,
	toNumber,
	unixTimestampSeconds,
	xmppPreKey,
	xmppSignedPreKey
} from '../Utils'
import { type KeyedMutex, makeKeyedMutex, makeMutex } from '../Utils/make-mutex'
import { isOfflineNode, makeOfflineNodeProcessor, type MessageType } from '../Utils/offline-node-processor'
import { RetryBudget } from '../Utils/retry-budget'
import { makeCachedLegacyRetryBudgetInitializer } from '../Utils/retry-budget-migration'
import { handleServerEncryptNotification } from '../Utils/server-encrypt-notification'
import { buildAckStanza } from '../Utils/stanza-ack'
import {
	buildMergedTcTokenIndexWrite,
	isTcTokenExpired,
	readTcTokenIndex,
	resolveIssuanceJid,
	resolveTcTokenJid,
	storeTcTokensFromIqResult,
	TC_TOKEN_INDEX_KEY
} from '../Utils/tc-token-utils'
import {
	areJidsSameUser,
	type BinaryNode,
	binaryNodeToString,
	getAllBinaryNodeChildren,
	getBinaryNodeChild,
	getBinaryNodeChildBuffer,
	getBinaryNodeChildren,
	getBinaryNodeChildString,
	getBinaryNodeChildUInt,
	isJidBroadcast,
	isJidGroup,
	isJidMetaAI,
	isJidNewsletter,
	isJidStatusBroadcast,
	isLidUser,
	isPnUser,
	jidDecode,
	jidNormalizedUser,
	type JidWithDevice,
	S_WHATSAPP_NET
} from '../WABinary'
import { extractGroupMetadata } from './groups'
import { makeMessagesSocket } from './messages-send'

// Share resend preparation locks between sockets using the same retry cache.
// This is process-local; separate cache objects/processes still need external coordination.
const resendLocksByCache = new WeakMap<CacheStore, KeyedMutex>()

type MexGqlData = Record<string, unknown>

type MexGqlResponse = {
	data?: MexGqlData
	errors?: unknown[]
}

type ReachoutTimelockNotificationPayload = {
	is_active?: boolean
	enforcement_type?: string
	time_enforcement_ends?: string
}

type NewsletterPaidPartnershipNotificationPayload = {
	newsletter_id?: string
	server_id?: string
}

const ENFORCEMENT_TYPE_VALUES = new Set<string>(Object.values(ReachoutTimelockEnforcementType))

function isValidEnforcementType(value: string | undefined): value is ReachoutTimelockEnforcementType {
	return typeof value === 'string' && ENFORCEMENT_TYPE_VALUES.has(value)
}

export const makeMessagesRecvSocket = (config: SocketConfig) => {
	const { logger, retryRequestDelayMs, maxMsgRetryCount, getMessage, shouldIgnoreJid, enableAutoSessionRecreation } =
		config
	const sock = makeMessagesSocket(config)
	const {
		userDevicesCache,
		devicesMutex,
		ev,
		authState,
		ws,
		messageMutex,
		notificationMutex,
		receiptMutex,
		signalRepository,
		query,
		upsertMessage,
		resyncAppState,
		onUnexpectedError,
		assertSessions,
		sendNode,
		relayMessage,
		sendReceipt,
		uploadPreKeys,
		sendPeerDataOperationMessage,
		messageRetryManager,
		messageRetryCoordinator,
		registerSocketEndHandler,
		issuePrivacyTokens,
		fetchAccountReachoutTimelock,
		placeholderResendCache
	} = sock

	const getLIDForPN = signalRepository.lidMapping.getLIDForPN.bind(signalRepository.lidMapping)

	/** this mutex ensures that each retryRequest will wait for the previous one to finish */
	const retryMutex = makeMutex()

	const msgRetryCache =
		config.msgRetryCounterCache ||
		(new NodeCache<number>({
			stdTTL: DEFAULT_CACHE_TTLS.MSG_RETRY, // 1 hour
			useClones: false
		}) as CacheStore)
	// The default cache is temporary and in-memory; a durable custom cache is
	// needed to retain budgets and the migration deadline across restarts.
	const legacyWindowMs = DEFAULT_CACHE_TTLS.MSG_RETRY * 1000
	const cacheLegacyInitializer = makeCachedLegacyRetryBudgetInitializer(msgRetryCache, legacyWindowMs)
	const retryBudget = new RetryBudget(
		msgRetryCache,
		maxMsgRetryCount,
		async identity => {
			const durableDeadline = await config.retryBudgetStore?.legacyDeadline?.(legacyWindowMs)
			if (durableDeadline !== undefined && Date.now() >= durableDeadline) return undefined
			return cacheLegacyInitializer(identity)
		},
		config.retryBudgetStore
	)
	const reportRetryExhaustion = (direction: 'incoming' | 'outgoing', count: number) => {
		try {
			config.onRetryBudgetExhausted?.({ direction, count })
		} catch (err) {
			logger.warn({ err }, 'retry budget exhaustion observer failed')
		}
	}

	let resendLocks = resendLocksByCache.get(msgRetryCache)
	if (!resendLocks) {
		resendLocks = makeKeyedMutex()
		resendLocksByCache.set(msgRetryCache, resendLocks)
	}

	const callOfferCache =
		config.callOfferCache ||
		new NodeCache<WACallEvent>({
			stdTTL: DEFAULT_CACHE_TTLS.CALL_OFFER, // 5 mins
			useClones: false
		})
	// Keep only non-signaling metadata after timeout; the offer (including relay
	// material) is removed from the caller's cache as before.
	const timedOutCallMetadata = new NodeCache<
		Pick<WACallEvent, 'from' | 'callerPn' | 'isVideo' | 'isGroup' | 'groupJid'>
	>({
		stdTTL: DEFAULT_CACHE_TTLS.CALL_OFFER,
		useClones: false
	})
	const callEventLocks = makeKeyedMutex()

	// Debounce identity-change session refreshes per JID to avoid bursts
	const identityAssertDebounce = new NodeCache<boolean>({ stdTTL: 5, useClones: false })
	const identityChangeCleanupTimers = new Map<string, ReturnType<typeof setTimeout>>()

	let sendActiveReceipts = false

	const fetchMessageHistory = async (
		count: number,
		oldestMsgKey: WAMessageKey,
		oldestMsgTimestamp: number | Long
	): Promise<string> => {
		if (!authState.creds.me?.id) {
			throw new Boom('Not authenticated')
		}

		let ts = oldestMsgTimestamp
		if (typeof ts === 'number' && ts > 1e11) {
			ts = Math.floor(ts / 1000)
		} else if (ts !== null && typeof ts === 'object' && 'toNumber' in ts) {
			const num = ts.toNumber()
			if (num > 1e11) {
				ts = Math.floor(num / 1000)
			}
		}

		const pdoMessage: proto.Message.IPeerDataOperationRequestMessage = {
			historySyncOnDemandRequest: {
				chatJid: oldestMsgKey.remoteJid,
				oldestMsgFromMe: oldestMsgKey.fromMe,
				oldestMsgId: oldestMsgKey.id,
				oldestMsgTimestampMs: ts,
				onDemandMsgCount: count
			},
			peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.HISTORY_SYNC_ON_DEMAND
		}

		return sendPeerDataOperationMessage(pdoMessage)
	}

	const requestPlaceholderResend = async (
		messageKey: WAMessageKey,
		msgData?: Partial<WAMessage>
	): Promise<string | undefined> => {
		if (!authState.creds.me?.id) {
			throw new Boom('Not authenticated')
		}

		if (await placeholderResendCache.get(messageKey?.id!)) {
			logger.debug({ messageKey }, 'already requested resend')
			return
		} else {
			// Store original message data so PDO response handler can preserve
			// metadata (LID details, timestamps, etc.) that the phone may omit
			await placeholderResendCache.set(messageKey?.id!, msgData || true)
		}

		await delay(2000)

		if (!(await placeholderResendCache.get(messageKey?.id!))) {
			logger.debug({ messageKey }, 'message received while resend requested')
			return 'RESOLVED'
		}

		const pdoMessage = {
			placeholderMessageResendRequest: [
				{
					messageKey
				}
			],
			peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.PLACEHOLDER_MESSAGE_RESEND
		}

		setTimeout(async () => {
			if (await placeholderResendCache.get(messageKey?.id!)) {
				logger.debug({ messageKey }, 'PDO message without response after 8 seconds. Phone possibly offline')
				await placeholderResendCache.del(messageKey?.id!)
			}
		}, 8_000)

		return sendPeerDataOperationMessage(pdoMessage)
	}

	const handleMexNotification = async (node: BinaryNode) => {
		const updateNode = getBinaryNodeChild(node, 'update')

		if (updateNode) {
			const opName = updateNode.attrs?.op_name
			if (!opName) {
				logger.warn({ node: binaryNodeToString(node) }, 'mex notification missing op_name, fallback to legacy')
				await handleLegacyMexNewsletterNotification(node)
				return
			}

			let mexResponse: MexGqlResponse
			try {
				mexResponse = JSON.parse(updateNode.content!.toString())
			} catch (error) {
				logger.error({ err: error, opName }, 'failed to parse mex notification JSON')
				return
			}

			if (mexResponse.errors?.length) {
				logger.warn({ errors: mexResponse.errors, opName }, 'mex notification has GQL errors')
				return
			}

			const data = mexResponse.data
			if (!data) {
				logger.warn({ opName }, 'mex notification has null data')
				return
			}

			logger.debug({ opName }, 'processing mex notification')

			switch (opName) {
				case 'NotificationUserReachoutTimelockUpdate':
					handleReachoutTimelockNotification(data)
					break

				case 'MessageCappingInfoNotification':
					handleMessageCappingNotification(data)
					break

				case 'NotificationNewsletterPaidPartnership':
					handleNewsletterPaidPartnershipNotification(data)
					break

				// newsletter ops still use the legacy <mex> child structure
				case 'NotificationNewsletterUpdate':
				case 'NotificationLinkedProfilesUpdates':
				case 'NotificationNewsletterAdminPromote':
				case 'NotificationNewsletterAdminDemote':
				case 'NotificationNewsletterUserSettingChange':
				case 'NotificationNewsletterJoin':
				case 'NotificationNewsletterLeave':
				case 'NotificationNewsletterStateChange':
				case 'NotificationNewsletterAdminMetadataUpdate':
				case 'NotificationNewsletterOwnerUpdate':
				case 'NotificationNewsletterAdminInviteRevoke':
				case 'NotificationNewsletterWamoSubStatusChange':
				case 'NotificationNewsletterBlockUser':
				case 'NotificationNewsletterMilestone':
				case 'NewsletterResponseStateUpdate':
					await handleLegacyMexNewsletterNotification(node)
					break

				default:
					logger.debug({ opName }, 'unhandled mex notification')
					break
			}

			return
		}

		await handleLegacyMexNewsletterNotification(node)
	}

	const handleReachoutTimelockNotification = (data: MexGqlData) => {
		const payload = data.xwa2_notify_account_reachout_timelock as ReachoutTimelockNotificationPayload | undefined

		if (!payload) {
			logger.warn('reachout timelock notification missing payload')
			return
		}

		if (!payload.is_active) {
			logger.info('reachout timelock restriction lifted')
			ev.emit('connection.update', {
				reachoutTimeLock: {
					isActive: false,
					enforcementType: ReachoutTimelockEnforcementType.DEFAULT
				}
			})
			return
		}

		// WA Web defaults to now+60s when the server omits the expiry
		const timeEnforcementEnds = payload.time_enforcement_ends
			? new Date(parseInt(payload.time_enforcement_ends, 10) * 1000)
			: new Date(Date.now() + 60_000)

		const enforcementType = isValidEnforcementType(payload.enforcement_type)
			? payload.enforcement_type
			: ReachoutTimelockEnforcementType.DEFAULT

		logger.info({ enforcementType, timeEnforcementEnds }, 'reachout timelock restriction set')

		ev.emit('connection.update', {
			reachoutTimeLock: {
				isActive: true,
				timeEnforcementEnds,
				enforcementType
			}
		})
	}

	const handleMessageCappingNotification = (data: MexGqlData) => {
		const payload = data.xwa2_notify_new_chat_messages_capping_info_update as NewChatMessageCapInfo | undefined

		if (!payload) {
			logger.warn('message capping notification missing payload')
			return
		}

		logger.info({ payload }, 'received message capping update')
		ev.emit('message-capping.update', payload)
	}

	const handleNewsletterPaidPartnershipNotification = (data: MexGqlData) => {
		const payload = data.xwa2_notify_newsletter_paid_partnership as
			| NewsletterPaidPartnershipNotificationPayload
			| undefined

		if (!payload?.newsletter_id) {
			logger.warn({ data }, 'newsletter paid partnership notification missing newsletter_id')
			return
		}

		logger.info({ payload }, 'received newsletter paid partnership update')
		ev.emit('newsletter-partnership.update', {
			id: payload.newsletter_id,
			server_id: payload.server_id ?? ''
		})
	}

	const handleLegacyMexNewsletterNotification = async (node: BinaryNode) => {
		const mexNode = getBinaryNodeChild(node, 'mex')
		const updateNode = mexNode?.content ? null : getBinaryNodeChild(node, 'update') || getAllBinaryNodeChildren(node)[0]
		const payloadNode = mexNode?.content ? mexNode : updateNode
		if (!payloadNode?.content) {
			logger.warn({ node: binaryNodeToString(node) }, 'invalid mex newsletter notification')
			return
		}

		let data: any
		try {
			const payloadContent = payloadNode.content
			if (Array.isArray(payloadContent)) {
				logger.warn({ payloadNode }, 'invalid mex newsletter notification payload format')
				return
			}

			const contentBuf =
				typeof payloadContent === 'string' ? Buffer.from(payloadContent, 'binary') : Buffer.from(payloadContent)
			data = JSON.parse(contentBuf.toString())
		} catch (error) {
			logger.error({ err: error, node: binaryNodeToString(node) }, 'failed to parse mex newsletter notification')
			return
		}

		const operation = data?.operation ?? payloadNode?.attrs?.op_name
		let updates = data?.updates
		if (!updates) {
			const linkedProfiles = data?.data?.xwa2_notify_linked_profiles
			if (linkedProfiles) {
				updates = [linkedProfiles]
			}
		}

		if (!updates || !operation) {
			logger.warn({ data }, 'invalid mex newsletter notification content')
			return
		}

		logger.info({ operation, updates }, 'got mex newsletter notification')

		switch (operation) {
			case 'NotificationNewsletterUpdate':
				for (const update of updates) {
					if (update.jid && update.settings && Object.keys(update.settings).length > 0) {
						ev.emit('newsletter-settings.update', {
							id: update.jid,
							update: update.settings
						})
					}
				}

				break

			case 'NotificationNewsletterAdminPromote':
				for (const update of updates) {
					if (update.jid && update.user) {
						ev.emit('newsletter-participants.update', {
							id: update.jid,
							author: node.attrs.from!,
							user: update.user,
							new_role: 'ADMIN',
							action: 'promote'
						})
					}
				}

				break

			case 'NotificationLinkedProfilesUpdates':
				for (const update of updates) {
					const lid = update?.jid
					const addedProfiles = Array.isArray(update?.added_profiles) ? update.added_profiles : []
					const mappings = []
					for (const profile of addedProfiles) {
						const pn = typeof profile === 'string' ? profile : (profile?.pn ?? profile?.jid ?? null)
						if (lid && pn) {
							const mapping = { lid, pn }
							ev.emit('lid-mapping.update', mapping)
							mappings.push(mapping)
						}
					}

					await signalRepository.lidMapping.storeLIDPNMappings(mappings)
				}

				break

			default:
				logger.info({ operation, data }, 'unhandled mex newsletter notification')
				break
		}
	}

	// Handles newsletter notifications
	const handleNewsletterNotification = async (node: BinaryNode) => {
		const from = node.attrs.from!
		const children = getAllBinaryNodeChildren(node)
		const author = node.attrs.participant!

		for (const child of children) {
			logger.debug({ from, child }, 'got newsletter notification')

			switch (child.tag) {
				case 'reaction': {
					const reactionUpdate = {
						id: from,
						server_id: child.attrs.message_id!,
						reaction: {
							code: getBinaryNodeChildString(child, 'reaction'),
							count: 1
						}
					}
					ev.emit('newsletter.reaction', reactionUpdate)
					break
				}

				case 'view': {
					const viewUpdate = {
						id: from,
						server_id: child.attrs.message_id!,
						count: parseInt(child.content?.toString() || '0', 10)
					}
					ev.emit('newsletter.view', viewUpdate)
					break
				}

				case 'participant': {
					const participantUpdate = {
						id: from,
						author,
						user: child.attrs.jid!,
						action: child.attrs.action!,
						new_role: child.attrs.role!
					}
					ev.emit('newsletter-participants.update', participantUpdate)
					break
				}

				case 'update': {
					const settingsNode = getBinaryNodeChild(child, 'settings')
					if (settingsNode) {
						const update: Record<string, any> = {}
						const nameNode = getBinaryNodeChild(settingsNode, 'name')
						if (nameNode?.content) update.name = nameNode.content.toString()

						const descriptionNode = getBinaryNodeChild(settingsNode, 'description')
						if (descriptionNode?.content) update.description = descriptionNode.content.toString()

						ev.emit('newsletter-settings.update', {
							id: from,
							update
						})
					}

					break
				}

				case 'message': {
					const plaintextNode = getBinaryNodeChild(child, 'plaintext')
					if (plaintextNode?.content) {
						try {
							const contentBuf =
								typeof plaintextNode.content === 'string'
									? Buffer.from(plaintextNode.content, 'binary')
									: Buffer.from(plaintextNode.content as Uint8Array)
							const messageProto = proto.Message.decode(contentBuf).toJSON()
							const fullMessage = proto.WebMessageInfo.fromObject({
								key: {
									remoteJid: from,
									id: child.attrs.message_id || child.attrs.server_id,
									fromMe: false // TODO: is this really true though
								},
								message: messageProto,
								messageTimestamp: +child.attrs.t!
							}).toJSON() as WAMessage
							await upsertMessage(fullMessage, 'append')
							logger.debug('Processed plaintext newsletter message')
						} catch (error) {
							logger.error({ error }, 'Failed to decode plaintext newsletter message')
						}
					}

					break
				}

				default:
					logger.warn({ node, child }, 'Unknown newsletter notification child')
					break
			}
		}
	}

	const sendMessageAck = async (node: BinaryNode, errorCode?: number) => {
		const stanza = buildAckStanza(node, errorCode, authState.creds.me?.id)
		logger.debug({ recv: { tag: node.tag, attrs: node.attrs }, sent: stanza.attrs }, 'sent ack')
		await sendNode(stanza)
	}

	const rejectCall = async (callId: string, callFrom: string) => {
		const stanza: BinaryNode = {
			tag: 'call',
			attrs: {
				from: authState.creds.me!.id,
				to: callFrom
			},
			content: [
				{
					tag: 'reject',
					attrs: {
						'call-id': callId,
						'call-creator': callFrom,
						count: '0'
					},
					content: undefined
				}
			]
		}
		await query(stanza)
	}

	/**
	 * Accept an incoming call. This is signalling only — the media session
	 * itself needs a media engine, see CALLING.md.
	 */
	const acceptCall = async (callId: string, callFrom: string) => {
		const offer = await callOfferCache.get<WACallEvent>(callId)
		if (offer?.status !== 'offer' || offer.from !== callFrom) {
			throw new Boom('Matching incoming call offer not found in cache', { statusCode: 404 })
		}

		const relay = offer.rawNode && getBinaryNodeChild(offer.rawNode, 'relay')
		if (!relay) {
			throw new Boom('Incoming call offer has no relay; cannot send accept', { statusCode: 400 })
		}

		const stanza: BinaryNode = {
			tag: 'call',
			attrs: {
				from: authState.creds.me!.id,
				to: callFrom
			},
			content: [
				{
					tag: 'accept',
					attrs: {
						'call-id': callId,
						'call-creator': offer.rawNode?.attrs['call-creator'] || callFrom,
						count: '0'
					},
					content: [relay]
				}
			]
		}
		const response: BinaryNode | undefined = await query(stanza, 10_000)
		if (!response) {
			throw new Boom('Call accept acknowledgement timed out; call status is unknown', { statusCode: 408 })
		}

		if (response.attrs.error) {
			throw new Boom('Call accept was rejected by the server', { data: { code: response.attrs.error } })
		}
	}

	/**
	 * Terminate an ongoing call. This is signalling only — the media session
	 * itself needs a media engine, see CALLING.md.
	 */
	const terminateCall = async (callId: string, callFrom: string) => {
		const stanza: BinaryNode = {
			tag: 'call',
			attrs: {
				from: authState.creds.me!.id,
				to: callFrom
			},
			content: [
				{
					tag: 'terminate',
					attrs: {
						'call-id': callId,
						'call-creator': callFrom,
						reason: 'user-terminated',
						count: '0'
					},
					content: undefined
				}
			]
		}
		await query(stanza)
	}

	const sendRetryRequest = async (node: BinaryNode, forceIncludeKeys = false) => {
		const { fullMessage } = decodeMessageNode(node, authState.creds.me!.id, authState.creds.me!.lid || '')
		const { key: msgKey } = fullMessage
		const msgId = msgKey.id!
		const retryTo = msgKey.remoteJid ?? undefined

		const budget = await retryBudget.consume({
			chat: msgKey.remoteJid!,
			messageId: msgId,
			participant: msgKey.participant,
			direction: 'incoming'
		})
		if (!budget.accepted) {
			reportRetryExhaustion('incoming', budget.count)
			logger.debug({ msgId, retryCount: budget.count }, 'reached retry limit')
			return
		}

		const retryCount = budget.count

		const { account, signedPreKey, signedIdentityKey: identityKey } = authState.creds
		const fromJid = node.attrs.from!

		// Check if we should recreate the session
		let shouldRecreateSession = false
		let recreateReason = ''

		if (enableAutoSessionRecreation && messageRetryManager && retryCount > 1) {
			try {
				// Check if we have a session with this JID
				const sessionId = signalRepository.jidToSignalProtocolAddress(fromJid)
				const hasSession = await signalRepository.validateSession(fromJid)
				const result = messageRetryManager.shouldRecreateSession(fromJid, hasSession.exists)
				shouldRecreateSession = result.recreate
				recreateReason = result.reason

				if (shouldRecreateSession) {
					logger.debug({ fromJid, retryCount, reason: recreateReason }, 'recreating session for retry')
					// Delete existing session to force recreation
					await authState.keys.set({ session: { [sessionId]: null } })
					forceIncludeKeys = true
				}
			} catch (error) {
				logger.warn({ error, fromJid }, 'failed to check session recreation')
			}
		}

		if (retryCount <= 2) {
			// Use new retry manager for phone requests if available
			if (messageRetryManager) {
				// Schedule phone request with delay (like whatsmeow)
				messageRetryManager.schedulePhoneRequest(
					msgId,
					async () => {
						try {
							const requestId = await requestPlaceholderResend(msgKey)
							logger.debug({ requestId, msgId }, 'sendRetryRequest: requested placeholder resend (scheduled)')
						} catch (error) {
							logger.warn({ err: error, msgId }, 'failed to send scheduled phone request')
						}
					},
					undefined,
					retryTo
				)
			} else {
				// Fallback to immediate request
				const msgId = await requestPlaceholderResend(msgKey)
				logger.debug(`sendRetryRequest: requested placeholder resend for message ${msgId}`)
			}
		}

		const deviceIdentity = encodeSignedDeviceIdentity(account!, true)
		await authState.keys.transaction(async () => {
			const receipt: BinaryNode = {
				tag: 'receipt',
				attrs: {
					id: msgId,
					type: 'retry',
					to: node.attrs.from!
				},
				content: [
					{
						tag: 'retry',
						attrs: {
							count: retryCount.toString(),
							id: node.attrs.id!,
							t: node.attrs.t!,
							v: '1',
							// ADD ERROR FIELD
							error: '0'
						}
					},
					{
						tag: 'registration',
						attrs: {},
						content: encodeBigEndian(authState.creds.registrationId)
					}
				]
			}

			if (node.attrs.recipient) {
				receipt.attrs.recipient = node.attrs.recipient
			}

			if (node.attrs.participant) {
				receipt.attrs.participant = node.attrs.participant
			}

			if (retryCount > 1 || forceIncludeKeys || shouldRecreateSession) {
				const { update, preKeys } = await getNextPreKeys(authState, 1)

				const [keyId] = Object.keys(preKeys)
				const key = preKeys[+keyId!]

				const content = receipt.content! as BinaryNode[]
				content.push({
					tag: 'keys',
					attrs: {},
					content: [
						{ tag: 'type', attrs: {}, content: Buffer.from(KEY_BUNDLE_TYPE) },
						{ tag: 'identity', attrs: {}, content: identityKey.public },
						xmppPreKey(key!, +keyId!),
						xmppSignedPreKey(signedPreKey),
						{ tag: 'device-identity', attrs: {}, content: deviceIdentity }
					]
				})

				ev.emit('creds.update', update)
			}

			await sendNode(receipt)

			logger.info({ msgAttrs: node.attrs, retryCount }, 'sent retry receipt')
		}, authState?.creds?.me?.id || 'sendRetryRequest')
	}

	// Mirrors WAWeb/Handle/PreKeyLow.js: skip a re-issued notification with the same stanza id.
	const inFlightPreKeyLow = new Set<string>()

	/**
	 * Fire-and-forget tctoken re-issuance after a peer's device identity changed.
	 * Mirrors WAWebSendTcTokenWhenDeviceIdentityChange — runs in parallel with
	 * the session refresh (not after it).
	 */
	const reissueTcTokenAfterIdentityChange = (from: string): void => {
		void (async () => {
			const normalizedJid = jidNormalizedUser(from)
			const tcJid = await resolveTcTokenJid(normalizedJid, getLIDForPN, logger)
			const tcTokenData = await authState.keys.get('tctoken', [tcJid])
			const senderTs = tcTokenData?.[tcJid]?.senderTimestamp

			if (senderTs === null || senderTs === undefined || isTcTokenExpired(senderTs)) {
				return
			}

			logger.debug({ jid: normalizedJid, senderTimestamp: senderTs }, 'identity changed, re-issuing tctoken')
			const getPNForLID = signalRepository.lidMapping.getPNForLID.bind(signalRepository.lidMapping)
			const issueJid = await resolveIssuanceJid(
				normalizedJid,
				sock.serverProps.lidTrustedTokenIssueToLid,
				getLIDForPN,
				getPNForLID,
				logger
			)
			const result = await issuePrivacyTokens([issueJid], senderTs)
			await storeTcTokensFromIqResult({
				result,
				fallbackJid: tcJid,
				keys: authState.keys,
				getLIDForPN,
				onNewJidStored: trackTcTokenJid,
				logger
			})
		})().catch(err => {
			logger.debug({ jid: from, err: err?.message }, 'failed to re-issue tctoken after identity change')
		})
	}

	const handleEncryptNotification = async (node: BinaryNode) => {
		const from = node.attrs.from
		if (from === S_WHATSAPP_NET) {
			await handleServerEncryptNotification(node, { query, uploadPreKeys, inFlightPreKeyLow, logger })
		} else {
			const result = await handleIdentityChange(node, {
				meId: authState.creds.me?.id,
				meLid: authState.creds.me?.lid,
				validateSession: signalRepository.validateSession,
				assertSessions,
				debounceCache: identityAssertDebounce,
				logger,
				onBeforeSessionRefresh: reissueTcTokenAfterIdentityChange,
				onParticipantIdentityChange: (jid, me) => {
					const normalized = jidNormalizedUser(jid)
					sock.recentlyChangedIdentities.add(normalized)
					ev.emit('identity-change', { jid: normalized, me })

					const existing = identityChangeCleanupTimers.get(normalized)
					if (existing) {
						clearTimeout(existing)
					}

					const timeout = setTimeout(
						() => {
							sock.recentlyChangedIdentities.delete(normalized)
							identityChangeCleanupTimers.delete(normalized)
						},
						10 * 60 * 1000
					)
					timeout.unref()
					identityChangeCleanupTimers.set(normalized, timeout)
				}
			})

			if (result.action === 'no_identity_node') {
				logger.info({ node }, 'unknown encrypt notification')
			}
		}
	}

	const handleGroupNotification = (fullNode: BinaryNode, child: BinaryNode, msg: Partial<WAMessage>) => {
		// TODO: Support PN/LID (Here is only LID now)

		const actingParticipantLid = fullNode.attrs.participant
		const actingParticipantPn = fullNode.attrs.participant_pn
		const actingParticipantUsername = fullNode.attrs.participant_username

		const affectedParticipantLid = getBinaryNodeChild(child, 'participant')?.attrs?.jid || actingParticipantLid!
		const affectedParticipantPn = getBinaryNodeChild(child, 'participant')?.attrs?.phone_number || actingParticipantPn!

		switch (child?.tag) {
			case 'create':
				const metadata = extractGroupMetadata(child)

				msg.messageStubType = WAMessageStubType.GROUP_CREATE
				msg.messageStubParameters = [metadata.subject]
				msg.key = { participant: metadata.owner, participantAlt: metadata.ownerPn }

				ev.emit('chats.upsert', [
					{
						id: metadata.id,
						name: metadata.subject,
						conversationTimestamp: metadata.creation
					}
				])
				ev.emit('groups.upsert', [
					{
						...metadata,
						author: actingParticipantLid,
						authorPn: actingParticipantPn,
						authorUsername: actingParticipantUsername
					}
				])
				break
			case 'ephemeral':
			case 'not_ephemeral':
				msg.message = {
					protocolMessage: {
						type: proto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING,
						ephemeralExpiration: +(child.attrs.expiration || 0)
					}
				}
				break
			case 'modify':
				const oldNumber = getBinaryNodeChildren(child, 'participant').map(p => p.attrs.jid!)
				msg.messageStubParameters = oldNumber || []
				msg.messageStubType = WAMessageStubType.GROUP_PARTICIPANT_CHANGE_NUMBER
				break
			case 'promote':
			case 'demote':
			case 'remove':
			case 'add':
			case 'leave':
				const stubType = `GROUP_PARTICIPANT_${child.tag.toUpperCase()}`
				msg.messageStubType = WAMessageStubType[stubType as keyof typeof WAMessageStubType]

				const participants = getBinaryNodeChildren(child, 'participant').map(({ attrs }) => {
					// TODO: Store LID MAPPINGS
					return {
						id: attrs.jid!,
						phoneNumber: isLidUser(attrs.jid) && isPnUser(attrs.phone_number) ? attrs.phone_number : undefined,
						lid: isPnUser(attrs.jid) && isLidUser(attrs.lid) ? attrs.lid : undefined,
						username: attrs.participant_username || attrs.username || undefined,
						admin: (attrs.type || null) as GroupParticipant['admin']
					}
				})

				if (
					participants.length === 1 &&
					// if recv. "remove" message and sender removed themselves
					// mark as left
					(areJidsSameUser(participants[0]!.id, actingParticipantLid) ||
						areJidsSameUser(participants[0]!.id, actingParticipantPn)) &&
					child.tag === 'remove'
				) {
					msg.messageStubType = WAMessageStubType.GROUP_PARTICIPANT_LEAVE
				}

				msg.messageStubParameters = participants.map(a => JSON.stringify(a))
				break
			case 'subject':
				msg.messageStubType = WAMessageStubType.GROUP_CHANGE_SUBJECT
				msg.messageStubParameters = [child.attrs.subject!]
				break
			case 'description':
				const description = getBinaryNodeChild(child, 'body')?.content?.toString()
				msg.messageStubType = WAMessageStubType.GROUP_CHANGE_DESCRIPTION
				msg.messageStubParameters = description ? [description] : undefined
				break
			case 'announcement':
			case 'not_announcement':
				msg.messageStubType = WAMessageStubType.GROUP_CHANGE_ANNOUNCE
				msg.messageStubParameters = [child.tag === 'announcement' ? 'on' : 'off']
				break
			case 'locked':
			case 'unlocked':
				msg.messageStubType = WAMessageStubType.GROUP_CHANGE_RESTRICT
				msg.messageStubParameters = [child.tag === 'locked' ? 'on' : 'off']
				break
			case 'invite':
				msg.messageStubType = WAMessageStubType.GROUP_CHANGE_INVITE_LINK
				msg.messageStubParameters = [child.attrs.code!]
				break
			case 'member_add_mode':
				const addMode = child.content
				if (addMode) {
					msg.messageStubType = WAMessageStubType.GROUP_MEMBER_ADD_MODE
					msg.messageStubParameters = [addMode.toString()]
				}

				break
			case 'membership_approval_mode':
				const approvalMode = getBinaryNodeChild(child, 'group_join')
				if (approvalMode) {
					msg.messageStubType = WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_MODE
					msg.messageStubParameters = [approvalMode.attrs.state!]
				}

				break
			case 'created_membership_requests':
				msg.messageStubType = WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST_NON_ADMIN_ADD
				msg.messageStubParameters = [
					JSON.stringify({ lid: affectedParticipantLid, pn: affectedParticipantPn }),
					'created',
					child.attrs.request_method!
				]
				break
			case 'revoked_membership_requests':
				const isDenied = areJidsSameUser(affectedParticipantLid, actingParticipantLid)
				// TODO: LIDMAPPING SUPPORT
				msg.messageStubType = WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST_NON_ADMIN_ADD
				msg.messageStubParameters = [
					JSON.stringify({ lid: affectedParticipantLid, pn: affectedParticipantPn }),
					isDenied ? 'revoked' : 'rejected'
				]
				break
		}
	}

	const handleDevicesNotification = async (node: BinaryNode) => {
		const [child] = getAllBinaryNodeChildren(node)
		const from = jidNormalizedUser(node.attrs.from)

		if (!child) {
			logger.debug({ from }, 'devices notification missing child, skipping')
			return
		}

		const tag = child.tag as 'add' | 'remove' | 'update'
		const deviceHash = child.attrs.device_hash
		const devices = getBinaryNodeChildren(child, 'device')

		if (areJidsSameUser(from, authState.creds.me!.id) || areJidsSameUser(from, authState.creds.me!.lid)) {
			const deviceJids = devices.map(d => d.attrs.jid)
			logger.info({ deviceJids }, 'got my own devices')
		}

		if (!devices.length) {
			logger.debug({ from, tag }, 'no devices in notification, skipping')
			return
		}

		type DecodedDevice = { jid: string; user: string; server: string; device?: number }
		const decoded: DecodedDevice[] = []
		for (const d of devices) {
			const jid = d.attrs.jid
			if (!jid) continue
			const parts = jidDecode(jid)
			if (!parts) {
				logger.debug({ jid }, 'failed to decode device jid, skipping')
				continue
			}

			decoded.push({ jid, user: parts.user, server: parts.server, device: parts.device })
		}

		if (!decoded.length) return

		await devicesMutex.mutex(async () => {
			const byUser = new Map<string, DecodedDevice[]>()
			for (const d of decoded) {
				const list = byUser.get(d.user) || []
				list.push(d)
				byUser.set(d.user, list)
			}

			for (const [user, entries] of byUser) {
				if (tag === 'update') {
					logger.debug({ user }, `${user}'s device list updated, dropping cached devices`)
					await userDevicesCache?.del(user)
					continue
				}

				if (tag === 'remove') {
					await signalRepository.deleteSession(entries.map(e => e.jid))
				}

				const existingCache: JidWithDevice[] = (await userDevicesCache?.get<JidWithDevice[]>(user)) || []
				if (!existingCache.length) {
					// No baseline yet; skip applying the delta so getUSyncDevices can
					// later fetch the full device list. Caching just the notification
					// entries would make a partial list look authoritative.
					logger.debug({ user, tag }, 'device list not cached, deferring to USync refresh')
					continue
				}

				const affected = new Set(entries.map(e => e.device))
				let updatedDevices: JidWithDevice[]
				switch (tag) {
					case 'add':
						logger.info({ deviceHash, count: entries.length }, 'devices added')
						updatedDevices = [
							...existingCache.filter(d => !affected.has(d.device)),
							...entries.map(e => ({ user: e.user, server: e.server, device: e.device }))
						]
						break
					case 'remove':
						logger.info({ deviceHash, count: entries.length }, 'devices removed')
						updatedDevices = existingCache.filter(d => !affected.has(d.device))
						break
					default:
						logger.debug({ tag }, 'Unknown device list change tag')
						continue
				}

				if (updatedDevices.length === 0) {
					await userDevicesCache?.del(user)
				} else {
					await userDevicesCache?.set(user, updatedDevices)
				}
			}
		})
	}

	const processNotification = async (node: BinaryNode) => {
		const result: Partial<WAMessage> = {}
		const [child] = getAllBinaryNodeChildren(node)
		const nodeType = node.attrs.type
		const from = jidNormalizedUser(node.attrs.from)

		switch (nodeType) {
			case 'newsletter':
				await handleNewsletterNotification(node)
				break
			case 'mex':
				await handleMexNotification(node)
				break
			case 'w:gp2':
				// TODO: HANDLE PARTICIPANT_PN
				handleGroupNotification(node, child!, result)
				break
			case 'mediaretry':
				const event = decodeMediaRetryNode(node)
				ev.emit('messages.media-update', [event])
				break
			case 'encrypt':
				await handleEncryptNotification(node)
				break
			case 'devices':
				try {
					await handleDevicesNotification(node)
				} catch (error) {
					logger.error({ error, node }, 'failed to handle devices notification')
				}

				break
			case 'server_sync':
				const update = getBinaryNodeChild(node, 'collection')
				if (update) {
					const name = update.attrs.name as WAPatchName
					await resyncAppState([name], false)
				}

				break
			case 'picture':
				const setPicture = getBinaryNodeChild(node, 'set')
				const delPicture = getBinaryNodeChild(node, 'delete')

				// TODO: WAJIDHASH stuff proper support inhouse
				ev.emit('contacts.update', [
					{
						id: jidNormalizedUser(node?.attrs?.from) || (setPicture || delPicture)?.attrs?.hash || '',
						imgUrl: setPicture ? 'changed' : 'removed'
					}
				])

				if (isJidGroup(from)) {
					const node = setPicture || delPicture
					result.messageStubType = WAMessageStubType.GROUP_CHANGE_ICON

					if (setPicture) {
						result.messageStubParameters = [setPicture.attrs.id!]
					}

					result.participant = node?.attrs.author
					result.key = {
						...(result.key || {}),
						participant: setPicture?.attrs.author
					}
				}

				break
			case 'account_sync':
				if (child!.tag === 'disappearing_mode') {
					const newDuration = +child!.attrs.duration!
					const timestamp = +child!.attrs.t!

					logger.info({ newDuration }, 'updated account disappearing mode')

					ev.emit('creds.update', {
						accountSettings: {
							...authState.creds.accountSettings,
							defaultDisappearingMode: {
								ephemeralExpiration: newDuration,
								ephemeralSettingTimestamp: timestamp
							}
						}
					})
				} else if (child!.tag === 'blocklist') {
					const blocklists = getBinaryNodeChildren(child, 'item')

					for (const { attrs } of blocklists) {
						const blocklist = [attrs.jid!]
						const type = attrs.action === 'block' ? 'add' : 'remove'
						ev.emit('blocklist.update', { blocklist, type })
					}
				}

				break
			case 'link_code_companion_reg': {
				const linkCodeCompanionReg = getBinaryNodeChild(node, 'link_code_companion_reg')
				// The server sends two notifications: immediately after companion_hello
				// (no stage attr, only link_code_pairing_ref) and after the phone user
				// enters the code (stage="primary_hello", all crypto fields present).
				// Only the latter can be processed — the former lacks the fields below.
				if (linkCodeCompanionReg?.attrs?.stage !== 'primary_hello') break
				const ref = toRequiredBuffer(getBinaryNodeChildBuffer(linkCodeCompanionReg, 'link_code_pairing_ref'))
				const primaryIdentityPublicKey = toRequiredBuffer(
					getBinaryNodeChildBuffer(linkCodeCompanionReg, 'primary_identity_pub')
				)
				const primaryEphemeralPublicKeyWrapped = toRequiredBuffer(
					getBinaryNodeChildBuffer(linkCodeCompanionReg, 'link_code_pairing_wrapped_primary_ephemeral_pub')
				)
				const codePairingPublicKey = await decipherLinkPublicKey(primaryEphemeralPublicKeyWrapped)
				const companionSharedKey = Curve.sharedKey(
					authState.creds.pairingEphemeralKeyPair.private,
					codePairingPublicKey
				)
				const random = randomBytes(32)
				const linkCodeSalt = randomBytes(32)
				const linkCodePairingExpanded = hkdf(companionSharedKey, 32, {
					salt: linkCodeSalt,
					info: 'link_code_pairing_key_bundle_encryption_key'
				})
				const encryptPayload = Buffer.concat([
					Buffer.from(authState.creds.signedIdentityKey.public),
					primaryIdentityPublicKey,
					random
				])
				const encryptIv = randomBytes(12)
				const encrypted = aesEncryptGCM(encryptPayload, linkCodePairingExpanded, encryptIv, Buffer.alloc(0))
				const encryptedPayload = Buffer.concat([linkCodeSalt, encryptIv, encrypted])
				const identitySharedKey = Curve.sharedKey(authState.creds.signedIdentityKey.private, primaryIdentityPublicKey)
				const identityPayload = Buffer.concat([companionSharedKey, identitySharedKey, random])
				authState.creds.advSecretKey = Buffer.from(hkdf(identityPayload, 32, { info: 'adv_secret' })).toString('base64')
				await query({
					tag: 'iq',
					attrs: {
						to: S_WHATSAPP_NET,
						type: 'set',
						id: sock.generateMessageTag(),
						xmlns: 'md'
					},
					content: [
						{
							tag: 'link_code_companion_reg',
							attrs: {
								jid: authState.creds.me!.id,
								stage: 'companion_finish'
							},
							content: [
								{
									tag: 'link_code_pairing_wrapped_key_bundle',
									attrs: {},
									content: encryptedPayload
								},
								{
									tag: 'companion_identity_public',
									attrs: {},
									content: authState.creds.signedIdentityKey.public
								},
								{
									tag: 'link_code_pairing_ref',
									attrs: {},
									content: ref
								}
							]
						}
					]
				})
				authState.creds.registered = true
				ev.emit('creds.update', authState.creds)
				break
			}

			case 'privacy_token':
				await handlePrivacyTokenNotification(node)
				break
		}

		if (Object.keys(result).length) {
			return result
		}
	}

	/**
	 * In-memory cache of storage JIDs with stored tctokens, seeded from the persisted index.
	 * Used to coalesce writes during a session; pruning always re-reads the persisted index
	 * to cover writes made by other layers (e.g. history sync).
	 */
	const tcTokenKnownJids = new Set<string>()

	const tcTokenIndexLoaded = (async () => {
		try {
			const jids = await readTcTokenIndex(authState.keys)
			for (const jid of jids) tcTokenKnownJids.add(jid)
			logger.debug({ count: tcTokenKnownJids.size }, 'loaded tctoken index')
		} catch (err: any) {
			logger.warn({ err: err?.message }, 'failed to load tctoken index')
		}
	})()

	let tcTokenIndexTimer: ReturnType<typeof setTimeout> | undefined

	async function flushTcTokenIndex() {
		if (tcTokenIndexTimer) {
			clearTimeout(tcTokenIndexTimer)
			tcTokenIndexTimer = undefined
		}

		// Merge with whatever is already persisted so we don't clobber writes from other
		// paths (history sync, concurrent sessions on the same store).
		const write = await buildMergedTcTokenIndexWrite(authState.keys, tcTokenKnownJids)
		return authState.keys.set({ tctoken: write })
	}

	function scheduleTcTokenIndexSave() {
		if (tcTokenIndexTimer) {
			clearTimeout(tcTokenIndexTimer)
		}

		tcTokenIndexTimer = setTimeout(() => {
			tcTokenIndexTimer = undefined
			flushTcTokenIndex().catch(err => {
				logger.warn({ err: err?.message }, 'failed to save tctoken index')
			})
		}, 5000)
	}

	function trackTcTokenJid(jid: string) {
		if (jid && jid !== TC_TOKEN_INDEX_KEY && !tcTokenKnownJids.has(jid)) {
			tcTokenKnownJids.add(jid)
			scheduleTcTokenIndexSave()
		}
	}

	const handlePrivacyTokenNotification = async (node: BinaryNode) => {
		const tokensNode = getBinaryNodeChild(node, 'tokens')
		if (!tokensNode) return

		const from = jidNormalizedUser(node.attrs.from)

		// WA Web uses: senderLid ?? toLid(from) for the storage key
		// The sender_lid attribute provides the LID directly when available
		const senderLid =
			node.attrs.sender_lid && isLidUser(jidNormalizedUser(node.attrs.sender_lid))
				? jidNormalizedUser(node.attrs.sender_lid)
				: undefined
		const fallbackJid = senderLid ?? (await resolveTcTokenJid(from, getLIDForPN, logger))

		logger.debug({ from, storageJid: fallbackJid }, 'processing privacy token notification')

		await storeTcTokensFromIqResult({
			result: node,
			fallbackJid,
			keys: authState.keys,
			getLIDForPN,
			onNewJidStored: trackTcTokenJid,
			logger
		})
	}

	async function decipherLinkPublicKey(data: Uint8Array | Buffer) {
		const buffer = toRequiredBuffer(data)
		const salt = buffer.slice(0, 32)
		const secretKey = await derivePairingCodeKey(authState.creds.pairingCode!, salt)
		const iv = buffer.slice(32, 48)
		const payload = buffer.slice(48, 80)
		return aesDecryptCTR(payload, secretKey, iv)
	}

	function toRequiredBuffer(data: Uint8Array | Buffer | undefined) {
		if (data === undefined) {
			throw new Boom('Invalid buffer', { statusCode: 400 })
		}

		return data instanceof Buffer ? data : Buffer.from(data)
	}

	const sendMessagesAgainPrepared = async (
		key: WAMessageKey,
		ids: string[],
		retryNode: BinaryNode,
		receiptNode: BinaryNode,
		preparedRetries: PreparedMessageRetry[]
	) => {
		const remoteJid = key.remoteJid!
		const participant = key.participant || remoteJid
		const activeIds: string[] = []
		const activePreparedRetries: PreparedMessageRetry[] = []

		for (const [index, id] of ids.entries()) {
			const preparedRetry = preparedRetries[index]
			if (!preparedRetry) continue
			if (preparedRetry.isCancelled() || messageRetryCoordinator.isMessageInvalidated(remoteJid, id)) {
				logger.debug({ jid: remoteJid, id }, 'skipping retry for edited or revoked message')
				continue
			}

			activeIds.push(id)
			activePreparedRetries.push(preparedRetry)
		}

		if (activeIds.length === 0) return

		const retryCount = +retryNode.attrs.count! || 1

		// Try to get messages from cache first, then fallback to getMessage
		const msgs: (proto.IMessage | undefined)[] = []
		for (const id of activeIds) {
			let msg: proto.IMessage | undefined

			// Try to get from retry cache first if enabled
			if (messageRetryManager) {
				const cachedMsg = messageRetryManager.getRecentMessage(remoteJid, id)
				if (cachedMsg) {
					msg = cachedMsg.message
					logger.debug({ jid: remoteJid, id }, 'found message in retry cache')
				}
			}

			// Fallback to getMessage if not found in cache
			if (!msg) {
				msg = await getMessage({ ...key, id })
				if (msg) {
					logger.debug({ jid: remoteJid, id }, 'found message via getMessage')
				}
			}

			msgs.push(msg)
		}

		const retryableIds: string[] = []
		const retryablePreparedRetries: PreparedMessageRetry[] = []
		const retryableMessages: proto.IMessage[] = []
		for (const [index, id] of activeIds.entries()) {
			const preparedRetry = activePreparedRetries[index]
			if (!preparedRetry) continue
			if (preparedRetry.isCancelled() || messageRetryCoordinator.isMessageInvalidated(remoteJid, id)) {
				logger.debug({ jid: remoteJid, id }, 'skipping retry for edited or revoked message')
				continue
			}

			const msg = msgs[index]
			if (!msg) {
				logger.debug({ jid: remoteJid, id }, 'recv retry request, but message not available')
				continue
			}

			const budget = await retryBudget.peek({ chat: remoteJid, messageId: id, participant, direction: 'outgoing' })
			if (!budget.accepted) {
				reportRetryExhaustion('outgoing', budget.count)
				logger.debug({ jid: remoteJid, id, retryCount: budget.count }, 'reached retry limit for resend')
				continue
			}

			if (preparedRetry.isCancelled() || messageRetryCoordinator.isMessageInvalidated(remoteJid, id)) {
				logger.debug({ jid: remoteJid, id }, 'retry invalidated during budget lookup')
				continue
			}

			retryableIds.push(id)
			retryablePreparedRetries.push(preparedRetry)
			retryableMessages.push(msg)
		}

		if (retryableIds.length === 0) return
		const msgId = retryableIds[0]

		// if it's the primary jid sending the request
		// just re-send the message to everyone
		// prevents the first message decryption failure
		const sendToAll = !jidDecode(participant)?.device

		const sessionId = signalRepository.jidToSignalProtocolAddress(participant)
		let injectedFromBundle = false

		const bundle = extractE2ESessionFromRetryReceipt(receiptNode)
		if (bundle) {
			try {
				await signalRepository.injectE2ESession({ jid: participant, session: bundle })
				injectedFromBundle = true
				logger.debug({ participant, retryCount }, 'injected session from retry receipt key bundle')
			} catch (error) {
				logger.warn({ error, participant }, 'failed to inject session from retry receipt')
			}
		}

		if (!injectedFromBundle) {
			const receivedRegId = getBinaryNodeChildUInt(receiptNode, 'registration', 4)
			if (typeof receivedRegId === 'number' && Number.isInteger(receivedRegId)) {
				const info = await signalRepository.getSessionInfo(participant)
				if (info && info.registrationId !== 0 && info.registrationId !== receivedRegId) {
					logger.info(
						{ participant, stored: info.registrationId, received: receivedRegId },
						'reg id mismatch on retry without bundle, deleting session'
					)
					await authState.keys.set({ session: { [sessionId]: null } })
				}
			}
		}

		const BASE_KEY_CHECK_RETRY = 2
		if (msgId && messageRetryManager) {
			const info = await signalRepository.getSessionInfo(participant)
			if (info) {
				if (retryCount === BASE_KEY_CHECK_RETRY) {
					messageRetryManager.saveBaseKey(sessionId, msgId, info.baseKey)
				} else if (retryCount > BASE_KEY_CHECK_RETRY) {
					if (messageRetryManager.hasSameBaseKey(sessionId, msgId, info.baseKey)) {
						logger.warn({ participant, retryCount }, 'base key collision on retry, forcing fresh session')
						await authState.keys.set({ session: { [sessionId]: null } })
					}

					messageRetryManager.deleteBaseKey(sessionId, msgId)
				}
			}
		}

		let shouldRecreateSession = false
		let recreateReason = ''

		if (enableAutoSessionRecreation && messageRetryManager && retryCount > 1 && !injectedFromBundle) {
			try {
				const hasSession = await signalRepository.validateSession(participant)
				const result = messageRetryManager.shouldRecreateSession(participant, hasSession.exists)
				shouldRecreateSession = result.recreate
				recreateReason = result.reason

				if (shouldRecreateSession) {
					logger.debug({ participant, retryCount, reason: recreateReason }, 'recreating session for outgoing retry')
					await authState.keys.set({ session: { [sessionId]: null } })
				}
			} catch (error) {
				logger.warn({ error, participant }, 'failed to check session recreation for outgoing retry')
			}
		}

		if (!injectedFromBundle) {
			await assertSessions([participant], true)
		}

		if (isJidGroup(remoteJid)) {
			await authState.keys.set({ 'sender-key-memory': { [remoteJid]: null } })
		}

		logger.debug(
			{ participant, sendToAll, shouldRecreateSession, recreateReason, injectedFromBundle },
			'prepared session for retry resend'
		)

		for (const [i, msg] of retryableMessages.entries()) {
			const id = retryableIds[i]
			if (!id) continue

			const preparedRetry = retryablePreparedRetries[i]!
			const resend = async () => {
				if (preparedRetry.isCancelled() || messageRetryCoordinator.isMessageInvalidated(remoteJid, id)) {
					logger.debug({ jid: remoteJid, id }, 'skipping retry for edited or revoked message')
					return
				}

				const budget = await retryBudget.consume({ chat: remoteJid, messageId: id, participant, direction: 'outgoing' })
				if (!budget.accepted) {
					reportRetryExhaustion('outgoing', budget.count)
					logger.debug({ jid: remoteJid, id, retryCount: budget.count }, 'reached retry limit for resend')
					return
				}

				if (preparedRetry.isCancelled() || messageRetryCoordinator.isMessageInvalidated(remoteJid, id)) {
					logger.debug({ jid: remoteJid, id }, 'retry invalidated after budget consumption')
					return
				}

				const msgRelayOpts: MessageRelayOptions = { messageId: id }

				if (sendToAll) {
					msgRelayOpts.useUserDevicesCache = false
				} else {
					msgRelayOpts.participant = {
						jid: participant,
						count: +retryNode.attrs.count!
					}
				}

				await relayMessage(key.remoteJid!, msg, msgRelayOpts)
				messageRetryManager?.markRetrySuccess(id, remoteJid)
			}

			try {
				await resend()
			} catch (error: unknown) {
				onUnexpectedError(error instanceof Error ? error : new Error(String(error)), `sending message again (${id})`)
			}
		}
	}

	const sendMessagesAgain = (key: WAMessageKey, ids: string[], retryNode: BinaryNode, receiptNode: BinaryNode) => {
		const remoteJid = key.remoteJid!
		// A repeated item in one receipt represents the same message, not another attempt.
		const uniqueIds = [...new Set(ids)]
		const preparedRetries = uniqueIds.map(id => messageRetryCoordinator.prepareRetry(remoteJid, id))
		// Session state is participant-scoped, so serialize the pre-check, session
		// preparation and resend together, even across sockets sharing this cache.
		return resendLocks
			.mutex(key.participant!, () =>
				messageRetryCoordinator.withMessageLocks(remoteJid, uniqueIds, () =>
					sendMessagesAgainPrepared(key, uniqueIds, retryNode, receiptNode, preparedRetries)
				)
			)
			.finally(() => {
				for (const preparedRetry of preparedRetries) preparedRetry.finish()
			})
	}

	const handleReceipt = async (node: BinaryNode) => {
		const { attrs, content } = node
		const isLid = attrs.from!.includes('lid')
		const isNodeFromMe = areJidsSameUser(
			attrs.participant || attrs.from,
			isLid ? authState.creds.me?.lid : authState.creds.me?.id
		)
		const remoteJid = !isNodeFromMe || isJidGroup(attrs.from) ? attrs.from : attrs.recipient
		const fromMe = !attrs.recipient || ((attrs.type === 'retry' || attrs.type === 'sender') && isNodeFromMe)

		const key: proto.IMessageKey = {
			remoteJid,
			id: '',
			fromMe,
			participant: attrs.participant
		}

		const ids = [attrs.id!]
		if (Array.isArray(content)) {
			const items = getBinaryNodeChildren(content[0], 'item')
			ids.push(...items.map(i => i.attrs.id!))
		}

		try {
			await Promise.all([
				receiptMutex.mutex(async () => {
					const status = getStatusFromReceiptType(attrs.type)
					if (
						typeof status !== 'undefined' &&
						// basically, we only want to know when a message from us has been delivered to/read by the other person
						// or another device of ours has read some messages
						(status >= proto.WebMessageInfo.Status.SERVER_ACK || !isNodeFromMe)
					) {
						if (isJidGroup(remoteJid) || isJidStatusBroadcast(remoteJid!)) {
							if (attrs.participant) {
								const updateKey: keyof MessageUserReceipt =
									status === proto.WebMessageInfo.Status.DELIVERY_ACK ? 'receiptTimestamp' : 'readTimestamp'
								ev.emit(
									'message-receipt.update',
									ids.map(id => ({
										key: { ...key, id },
										receipt: {
											userJid: jidNormalizedUser(attrs.participant),
											[updateKey]: +attrs.t!
										}
									}))
								)
							}
						} else {
							ev.emit(
								'messages.update',
								ids.map(id => ({
									key: { ...key, id },
									update: { status }
								}))
							)
							// the receipt time is not the message's send time: publish it on
							// message-receipt.update instead of overwriting messageTimestamp
							const timestamp = Number(attrs.t)
							const timestampField =
								status === proto.WebMessageInfo.Status.DELIVERY_ACK
									? 'receiptTimestamp'
									: status === proto.WebMessageInfo.Status.READ
										? 'readTimestamp'
										: status === proto.WebMessageInfo.Status.PLAYED
											? 'playedTimestamp'
											: undefined
							if (
								!isJidBroadcast(remoteJid) &&
								!isJidBroadcast(attrs.from) &&
								timestampField &&
								Number.isSafeInteger(timestamp) &&
								timestamp > 0
							) {
								ev.emit(
									'message-receipt.update',
									ids.map(id => ({
										key: { ...key, id },
										receipt: { userJid: jidNormalizedUser(attrs.from), [timestampField]: timestamp }
									}))
								)
							}
						}
					}

					if (attrs.type === 'retry') {
						// correctly set who is asking for the retry
						key.participant = key.participant || attrs.from
						const retryNode = getBinaryNodeChild(node, 'retry')
						if (ids[0] && key.participant && key.remoteJid && retryNode && key.fromMe) {
							try {
								logger.debug({ attrs, key }, 'recv retry request')
								await sendMessagesAgain(key, ids, retryNode, node)
							} catch (error: unknown) {
								onUnexpectedError(error instanceof Error ? error : new Error(String(error)), 'sending message again')
							}
						} else {
							logger.info({ attrs, key }, 'invalid retry receipt or message not from this account')
						}
					}
				})
			])
		} finally {
			await sendMessageAck(node).catch(ackErr => logger.error({ ackErr }, 'failed to ack receipt'))
		}
	}

	const handleNotification = async (node: BinaryNode) => {
		const remoteJid = node.attrs.from

		try {
			await Promise.all([
				notificationMutex.mutex(async () => {
					const msg = await processNotification(node)
					if (msg) {
						const fromMe = areJidsSameUser(node.attrs.participant || remoteJid, authState.creds.me!.id)
						const { senderAlt: participantAlt, addressingMode } = extractAddressingContext(node)
						msg.key = {
							remoteJid,
							fromMe,
							participant: node.attrs.participant,
							participantAlt,
							participantUsername: node.attrs.participant_username,
							addressingMode,
							id: node.attrs.id,
							...(msg.key || {})
						}
						msg.participant ??= node.attrs.participant
						msg.messageTimestamp = +node.attrs.t!

						const fullMsg = proto.WebMessageInfo.fromObject(msg) as WAMessage
						await upsertMessage(fullMsg, 'append')
					}
				})
			])
		} finally {
			await sendMessageAck(node).catch(ackErr => logger.error({ ackErr }, 'failed to ack notification'))
		}
	}

	// The secret a bot's reply is encrypted with is the messageSecret of the message we sent it.
	const getBotMessageSecret = async (key: WAMessageKey) => {
		let message = messageRetryManager?.getRecentMessage(key.remoteJid!, key.id!)?.message
		if (!message) {
			try {
				message = await getMessage(key)
			} catch (err) {
				logger.warn({ err, key }, 'failed to get message for bot reply secret')
			}
		}

		return message?.messageContextInfo?.messageSecret
	}

	const handleMessage = async (node: BinaryNode) => {
		const isBotReply = getBinaryNodeChildren(node, 'enc').some(enc => enc.attrs.type === 'msmsg')

		let acked = false

		try {
			const {
				fullMessage: msg,
				category,
				author,
				decrypt
			} = decryptMessageNode(
				node,
				authState.creds.me!.id,
				authState.creds.me!.lid || '',
				signalRepository,
				logger,
				getBotMessageSecret
			)

			const alt = msg.key.participantAlt || msg.key.remoteJidAlt
			// store new mappings we didn't have before
			if (!!alt) {
				const altServer = jidDecode(alt)?.server
				const primaryJid = msg.key.participant || msg.key.remoteJid!
				if (altServer === 'lid') {
					if (!(await signalRepository.lidMapping.getPNForLID(alt))) {
						await signalRepository.lidMapping.storeLIDPNMappings([{ lid: alt, pn: primaryJid }])
						await signalRepository.migrateSession(primaryJid, alt)
					}
				} else {
					await signalRepository.lidMapping.storeLIDPNMappings([{ lid: primaryJid, pn: alt }])
					await signalRepository.migrateSession(alt, primaryJid)
				}
			}

			// Per-chat lock: messages within a chat keep their arrival order
			// (decrypt -> receipts -> upsert), while different chats process in
			// parallel. A Signal session only ever serves one chat, so this
			// split cannot race a ratchet. '__no-chat__' is the defensive
			// fallback for a stanza without a remoteJid.
			await messageMutex.mutex(msg.key.remoteJid || '__no-chat__', async () => {
				await decrypt()

				if (msg.key?.remoteJid && msg.key?.id && msg.message && messageRetryManager) {
					messageRetryManager.addRecentMessage(msg.key.remoteJid, msg.key.id, msg.message)
				}

				// message failed to decrypt
				if (msg.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT && msg.category !== 'peer') {
					if (msg?.messageStubParameters?.[0] === MISSING_KEYS_ERROR_TEXT) {
						acked = true
						return sendMessageAck(node, NACK_REASONS.ParsingError)
					}

					// A bot reply is not Signal-encrypted, so a retry receipt cannot help
					if (isBotReply) {
						logger.debug({ key: msg.key, reason: msg.messageStubParameters?.[0] }, 'failed to decrypt bot reply')
						acked = true
						return sendMessageAck(node, NACK_REASONS.MissingMessageSecret)
					}

					if (msg.messageStubParameters?.[0] === NO_MESSAGE_FOUND_ERROR_TEXT) {
						// Message arrived without encryption (e.g. CTWA ads messages).
						// Check if this is eligible for placeholder resend (matching WA Web filters).
						const unavailableNode = getBinaryNodeChild(node, 'unavailable')
						const unavailableType = unavailableNode?.attrs?.type
						if (
							unavailableType === 'bot_unavailable_fanout' ||
							unavailableType === 'hosted_unavailable_fanout' ||
							unavailableType === 'view_once_unavailable_fanout'
						) {
							logger.debug(
								{ msgId: msg.key.id, unavailableType },
								'skipping placeholder resend for excluded unavailable type'
							)
							acked = true
							return sendMessageAck(node)
						}

						const messageAge = unixTimestampSeconds() - toNumber(msg.messageTimestamp)
						if (messageAge > PLACEHOLDER_MAX_AGE_SECONDS) {
							logger.debug({ msgId: msg.key.id, messageAge }, 'skipping placeholder resend for old message')
							acked = true
							return sendMessageAck(node)
						}

						// Request the real content from the phone via placeholder resend PDO.
						// Upsert the CIPHERTEXT stub as a placeholder (like WA Web's processPlaceholderMsg),
						// and store the requestId in stubParameters[1] so users can correlate
						// with the incoming PDO response event.
						const cleanKey: proto.IMessageKey = {
							remoteJid: msg.key.remoteJid,
							fromMe: msg.key.fromMe,
							id: msg.key.id,
							participant: msg.key.participant
						}
						// Cache the original message metadata so the PDO response handler
						// can preserve key fields (LID details etc.) that the phone may omit
						const msgData: Partial<WAMessage> = {
							key: msg.key,
							messageTimestamp: msg.messageTimestamp,
							pushName: msg.pushName,
							participant: msg.participant,
							verifiedBizName: msg.verifiedBizName
						}
						// honour a caller-supplied retry cache here too: a stored count at the
						// ceiling means the caller does not want another placeholder request
						const budget = await retryBudget.peek({
							chat: msg.key.remoteJid!,
							messageId: msg.key.id!,
							participant: msg.key.participant,
							direction: 'incoming'
						})
						if (budget.accepted) {
							requestPlaceholderResend(cleanKey, msgData)
								.then(requestId => {
									if (requestId && requestId !== 'RESOLVED') {
										logger.debug(
											{ msgId: msg.key.id, requestId },
											'requested placeholder resend for unavailable message'
										)
										ev.emit('messages.update', [
											{
												key: msg.key,
												update: { messageStubParameters: [NO_MESSAGE_FOUND_ERROR_TEXT, requestId] }
											}
										])
									}
								})
								.catch(err => {
									logger.warn(
										{ err, msgId: msg.key.id },
										'failed to request placeholder resend for unavailable message'
									)
								})
						}

						acked = true
						await sendMessageAck(node)
						// Don't return — fall through to upsertMessage so the stub is emitted
					} else if (msg.key.fromMe) {
						// A retry receipt only makes sense for a message from SOMEONE ELSE.
						// An undecryptable `fromMe` message is the echo of our own account
						// synced from another of our devices, encrypted under the ORIGINATING
						// device's session — not under a session this client holds. Asking for
						// a resend is asking ourselves; the server answers with
						// `<stream:error><ack/>` and tears the stream down (surfaces as a 500
						// "bad session" close, which it is not). Ack and move on: a retry for
						// our own message cannot bring the content back, and keeping the
						// connection alive is what matters.
						logger.debug({ key: msg.key }, 'undecryptable fromMe message: acking without a retry receipt')
						acked = true
						await sendMessageAck(node)
						// Don't return — fall through to upsertMessage so the stub is emitted
					} else {
						// Skip retry for expired status messages (>24h old)
						if (isJidStatusBroadcast(msg.key.remoteJid!)) {
							const messageAge = unixTimestampSeconds() - toNumber(msg.messageTimestamp)
							if (messageAge > STATUS_EXPIRY_SECONDS) {
								logger.debug(
									{ msgId: msg.key.id, messageAge, remoteJid: msg.key.remoteJid },
									'skipping retry for expired status message'
								)
								acked = true
								return sendMessageAck(node)
							}
						}

						logger.debug('[handleMessage] Attempting retry request for failed decryption')

						// WAWeb only retry-receipts here; server emits PreKeyLow if prekeys run low.
						await retryMutex.mutex(async () => {
							try {
								if (!ws.isOpen) {
									logger.debug({ node }, 'Connection closed, skipping retry')
									return
								}

								const encNode = getBinaryNodeChild(node, 'enc')
								await sendRetryRequest(node, !encNode)
								if (retryRequestDelayMs) {
									await delay(retryRequestDelayMs)
								}
							} catch (err) {
								onUnexpectedError(err instanceof Error ? err : new Error(String(err)), 'sending retry request')
							}

							acked = true
							await sendMessageAck(node, NACK_REASONS.UnhandledError)
						})
					}
				} else {
					if (messageRetryManager && msg.key.id) {
						messageRetryManager.cancelPendingPhoneRequest(msg.key.id, msg.key.remoteJid ?? undefined)
					}

					const isNewsletter = isJidNewsletter(msg.key.remoteJid!)
					if (!isNewsletter) {
						// no type in the receipt => message delivered
						let type: MessageReceiptType = undefined
						let participant = msg.key.participant
						if (category === 'peer') {
							// special peer message
							type = 'peer_msg'
						} else if (msg.key.fromMe) {
							// message was sent by us from a different device
							type = 'sender'
							// need to specially handle this case
							if (isLidUser(msg.key.remoteJid!) || isLidUser(msg.key.remoteJidAlt) || isJidMetaAI(msg.key.remoteJid!)) {
								participant = author // TODO: investigate sending receipts to LIDs and not PNs
							}
						} else if (!sendActiveReceipts) {
							type = 'inactive'
						}

						acked = true
						await sendReceipt(msg.key.remoteJid!, participant!, [msg.key.id!], type)

						// send ack for history message
						const isAnyHistoryMsg = getHistoryMsg(msg.message!)
						if (isAnyHistoryMsg) {
							const jid = jidNormalizedUser(msg.key.remoteJid!)
							await sendReceipt(jid, undefined, [msg.key.id!], 'hist_sync') // TODO: investigate
						}
					} else {
						acked = true
						await sendMessageAck(node)
						logger.debug({ key: msg.key }, 'processed newsletter message without receipts')
					}
				}

				cleanMessage(msg, authState.creds.me!.id, authState.creds.me!.lid!)

				await upsertMessage(msg, isOfflineNode(node) ? 'append' : 'notify')
			})
		} catch (error) {
			onUnexpectedError(error as Error, 'handling message')
			if (!acked) {
				await sendMessageAck(node, NACK_REASONS.UnhandledError).catch(ackErr =>
					logger.error({ ackErr }, 'failed to ack message after error')
				)
			}
		}
	}

	const handleCallUnlocked = async (node: BinaryNode) => {
		try {
			const { attrs } = node
			const [infoChild] = getAllBinaryNodeChildren(node)

			if (!infoChild) {
				throw new Boom('Missing call info in call node')
			}

			const status = getCallStatusFromNode(infoChild)

			const callId = infoChild.attrs['call-id']!
			const from = infoChild.attrs.from! || infoChild.attrs['call-creator']!

			const call: WACallEvent = {
				chatId: attrs.from!,
				from,
				callerPn: infoChild.attrs['caller_pn'],
				id: callId,
				date: new Date(+attrs.t! * 1000),
				offline: isOfflineNode(node),
				status,
				rawNode: infoChild
			}

			if (status === 'relaylatency') {
				const latencyValue = infoChild.attrs.latency || infoChild.attrs['latency_ms'] || infoChild.attrs['latency-ms']
				const latencyMs = latencyValue ? Number(latencyValue) : undefined
				if (Number.isFinite(latencyMs)) {
					call.latencyMs = latencyMs
				}
			}

			if (status === 'offer') {
				timedOutCallMetadata.del(call.id)
				call.isVideo = !!getBinaryNodeChild(infoChild, 'video')
				call.isGroup = infoChild.attrs.type === 'group' || !!infoChild.attrs['group-jid']
				call.groupJid = infoChild.attrs['group-jid']
				await callOfferCache.set(call.id, call)
			}

			const existingCall = await callOfferCache.get<WACallEvent>(call.id)
			const timedOut = status === 'terminate' ? timedOutCallMetadata.get(call.id) : undefined
			const prior = existingCall || (call.from && timedOut?.from === call.from ? timedOut : undefined)

			// use existing call info to populate this event
			if (prior) {
				call.isVideo = prior.isVideo
				call.isGroup = prior.isGroup
				call.groupJid = call.groupJid || prior.groupJid
				call.callerPn = call.callerPn || prior.callerPn
			}

			if (status === 'timeout' && existingCall) {
				timedOutCallMetadata.set(call.id, {
					from: existingCall.from,
					callerPn: call.callerPn,
					isVideo: call.isVideo,
					isGroup: call.isGroup,
					groupJid: call.groupJid
				})
			} else if (status === 'reject' || status === 'accept' || status === 'terminate') {
				timedOutCallMetadata.del(call.id)
			}

			// delete data once call has ended
			if (status === 'reject' || status === 'accept' || status === 'timeout' || status === 'terminate') {
				await callOfferCache.del(call.id)
			}

			ev.emit('call', [call])
		} catch (error) {
			onUnexpectedError(error as Error, 'handling call')
		} finally {
			await sendMessageAck(node).catch(ackErr => logger.error({ ackErr }, 'failed to ack call'))
		}
	}

	// Serialize call updates for one call, including asynchronous custom-cache I/O.
	const handleCall = (node: BinaryNode) => {
		const callId = getAllBinaryNodeChildren(node)[0]?.attrs['call-id']
		return callId ? callEventLocks.mutex(callId, () => handleCallUnlocked(node)) : handleCallUnlocked(node)
	}

	const handleBadAck = async ({ attrs }: BinaryNode) => {
		const key: WAMessageKey = { remoteJid: attrs.from, fromMe: true, id: attrs.id }

		// WARNING: REFRAIN FROM ENABLING THIS FOR NOW. IT WILL CAUSE A LOOP
		// // current hypothesis is that if pash is sent in the ack
		// // it means -- the message hasn't reached all devices yet
		// // we'll retry sending the message here
		// if(attrs.phash) {
		// 	logger.info({ attrs }, 'received phash in ack, resending message...')
		// 	const msg = await getMessage(key)
		// 	if(msg) {
		// 		await relayMessage(key.remoteJid!, msg, { messageId: key.id!, useUserDevicesCache: false })
		// 	} else {
		// 		logger.warn({ attrs }, 'could not send message again, as it was not found')
		// 	}
		// }

		// error in acknowledgement,
		// device could not display the message
		if (attrs.error) {
			const isReachoutTimelocked = attrs.error === String(NACK_REASONS.SenderReachoutTimelocked)

			if (attrs.error === SERVER_ERROR_CODES.MessageAccountRestriction) {
				// 463 = 1:1 message missing privacy token (tctoken). Usually means the
				// account is restricted: WhatsApp blocks starting new chats but preserves
				// existing ones, since established chats already carry a tctoken.
				// WA Web prevents this client-side (disables the compose bar).
				// No retry — retrying counts as another "reach out" and worsens the restriction.
				logger.warn(
					{ msgId: attrs.id, from: attrs.from },
					'error 463: account restricted or missing tctoken for contact'
				)

				const ackFrom = attrs.from
				if (ackFrom && !inFlight463Recoveries.has(ackFrom)) {
					inFlight463Recoveries.add(ackFrom)
					void (async () => {
						try {
							const getPNForLID = signalRepository.lidMapping.getPNForLID.bind(signalRepository.lidMapping)
							const tcStorageJid = await resolveTcTokenJid(ackFrom, getLIDForPN, logger)
							const issueJid = await resolveIssuanceJid(
								ackFrom,
								sock.serverProps.lidTrustedTokenIssueToLid,
								getLIDForPN,
								getPNForLID,
								logger
							)
							const result = await issuePrivacyTokens([issueJid], unixTimestampSeconds())
							await storeTcTokensFromIqResult({
								result,
								fallbackJid: tcStorageJid,
								keys: authState.keys,
								getLIDForPN,
								onNewJidStored: trackTcTokenJid,
								logger
							})
							logger.debug({ from: ackFrom }, 'completed 463 token recovery issuance')
						} catch (err: any) {
							logger.debug({ from: ackFrom, err: err?.message }, 'failed 463 token recovery issuance')
						} finally {
							inFlight463Recoveries.delete(ackFrom)
						}
					})()
				}
			} else if (attrs.error === SERVER_ERROR_CODES.SmaxInvalid) {
				logger.warn(
					{ msgId: attrs.id, from: attrs.from },
					'smax-invalid (479): stanza rejected by server — likely stale device session or malformed addressing'
				)
			} else if (isReachoutTimelocked) {
				// user is temporarily restricted, fetch current restriction details
				await fetchAccountReachoutTimelock().catch(err => logger.warn({ err }, 'failed to fetch reachout timelock'))
				logger.warn({ attrs }, 'received error in ack')
			} else {
				logger.warn({ attrs }, 'received error in ack')
			}

			ev.emit('messages.update', [
				{
					key,
					update: {
						status: WAMessageStatus.ERROR,
						messageStubParameters: isReachoutTimelocked ? [attrs.error, ACCOUNT_RESTRICTED_TEXT] : [attrs.error]
					}
				}
			])
		}
	}

	/// processes a node with the given function
	/// and adds the task to the existing buffer if we're buffering events
	const processNodeWithBuffer = async <T>(
		node: BinaryNode,
		identifier: string,
		exec: (node: BinaryNode, offline: boolean) => Promise<T>
	) => {
		ev.buffer()
		await execTask()
		ev.flush()

		function execTask() {
			return exec(node, false).catch(err => onUnexpectedError(err, identifier))
		}
	}

	const offlineNodeProcessor = makeOfflineNodeProcessor(
		new Map<MessageType, (node: BinaryNode) => Promise<void>>([
			['message', handleMessage],
			['call', handleCall],
			['receipt', handleReceipt],
			['notification', handleNotification]
		]),
		{
			isWsOpen: () => ws.isOpen,
			onUnexpectedError,
			yieldToEventLoop: () => new Promise(resolve => setImmediate(resolve)),
			onBackpressureChange: backpressured => {
				if (backpressured) {
					// Stop reading new frames until the backlog drains. Nothing is
					// dropped: unacked stanzas stay the server's responsibility and
					// are re-delivered, and outgoing acks/keepalives are unaffected.
					logger.warn(
						{ queueDepth: offlineNodeProcessor.size() },
						'offline queue high-water mark reached, pausing websocket intake'
					)
					ws.pause()
				} else {
					logger.info({ queueDepth: offlineNodeProcessor.size() }, 'offline queue drained, resuming websocket intake')
					ws.resume()
				}
			}
		}
	)

	const processNode = async (
		type: MessageType,
		node: BinaryNode,
		identifier: string,
		exec: (node: BinaryNode) => Promise<void>
	) => {
		// Fast path: ack and drop ignored JIDs before entering the buffer/queue
		const from = node.attrs.from
		let ignoreJid = from
		if (type === 'receipt' && from) {
			const attrs = node.attrs
			const isLid = attrs.from!.includes('lid')
			const isNodeFromMe = areJidsSameUser(
				attrs.participant || attrs.from,
				isLid ? authState.creds.me?.lid : authState.creds.me?.id
			)
			ignoreJid = !isNodeFromMe || isJidGroup(attrs.from) ? attrs.from : attrs.recipient
		}

		if (ignoreJid && ignoreJid !== S_WHATSAPP_NET && shouldIgnoreJid(ignoreJid)) {
			await sendMessageAck(node, type === 'message' ? NACK_REASONS.UnhandledError : undefined)
			return
		}

		const isOffline = isOfflineNode(node)

		if (isOffline) {
			offlineNodeProcessor.enqueue(type, node)
		} else {
			await processNodeWithBuffer(node, identifier, exec)
		}
	}

	// recv a message
	ws.on('CB:message', async (node: BinaryNode) => {
		await processNode('message', node, 'processing message', handleMessage)
	})

	ws.on('CB:call', async (node: BinaryNode) => {
		await processNode('call', node, 'handling call', handleCall)
	})

	ws.on('CB:receipt', async node => {
		await processNode('receipt', node, 'handling receipt', handleReceipt)
	})

	ws.on('CB:notification', async (node: BinaryNode) => {
		await processNode('notification', node, 'handling notification', handleNotification)
	})

	// WhatsApp delivers some contacts' status updates as top-level <status> stanzas.
	// They are never decrypted here; acking keeps the server from re-delivering them
	// and from closing the stream with a class="status" ack error ~50 min later.
	// Newsletter statuses are not acked, matching whatsmeow.
	ws.on('CB:status', async (node: BinaryNode) => {
		const from = node.attrs.from
		if (from && jidDecode(from)?.server === 'newsletter') {
			return
		}

		await sendMessageAck(node).catch(error => onUnexpectedError(error, 'acking status stanza'))
	})

	ws.on('CB:ack,class:message', (node: BinaryNode) => {
		handleBadAck(node).catch(error => onUnexpectedError(error, 'handling bad ack'))
	})

	ev.on('call', async ([call]) => {
		if (!call) {
			return
		}

		// missed call + group call notification message generation
		if (call.status === 'timeout' || (call.status === 'offer' && call.isGroup)) {
			const msg: WAMessage = {
				key: {
					remoteJid: call.chatId,
					id: call.id,
					fromMe: false
				},
				messageTimestamp: unixTimestampSeconds(call.date)
			}
			if (call.status === 'timeout') {
				if (call.isGroup) {
					msg.messageStubType = call.isVideo
						? WAMessageStubType.CALL_MISSED_GROUP_VIDEO
						: WAMessageStubType.CALL_MISSED_GROUP_VOICE
				} else {
					msg.messageStubType = call.isVideo ? WAMessageStubType.CALL_MISSED_VIDEO : WAMessageStubType.CALL_MISSED_VOICE
				}
			} else {
				msg.message = { call: { callKey: Buffer.from(call.id) } }
			}

			const protoMsg = proto.WebMessageInfo.fromObject(msg) as WAMessage
			await upsertMessage(protoMsg, call.offline ? 'append' : 'notify')
		}
	})

	/** timestamp of last tctoken prune run — throttles to once per 24h */
	let lastTcTokenPruneTs = 0
	/** dedupe in-flight 463 recovery token issuance by target JID */
	const inFlight463Recoveries = new Set<string>()

	ev.on('connection.update', ({ isOnline, connection }) => {
		if (typeof isOnline !== 'undefined') {
			sendActiveReceipts = isOnline
			logger.trace(`sendActiveReceipts set to "${sendActiveReceipts}"`)
		}

		// A reconnect creates a fresh underlying websocket that knows nothing
		// about a pause applied to its predecessor — re-apply it if the
		// offline backlog is still past the high-water mark
		if (connection === 'open') {
			if (offlineNodeProcessor.isBackpressured()) {
				logger.warn(
					{ queueDepth: offlineNodeProcessor.size() },
					'reconnected with offline queue still backpressured, pausing websocket intake'
				)
				ws.pause()
			}

			// A paused socket cannot deliver a new stanza to restart the drain.
			offlineNodeProcessor.resume()
		}

		// Flush pending tctoken index save on disconnect to avoid writing after close
		if (connection === 'close' && tcTokenIndexTimer) {
			clearTimeout(tcTokenIndexTimer)
			tcTokenIndexTimer = undefined
			// Best-effort flush — may fail if store is already closed
			try {
				void Promise.resolve(flushTcTokenIndex()).catch(() => {})
			} catch {
				/* ignore sync errors */
			}
		}

		// Prune expired tctokens when coming online, at most once per 24 hours
		// Matches WA Web's CLEAN_TC_TOKENS task
		// Note: don't gate on tcTokenKnownJids.size — the index may still be loading
		if (isOnline) {
			const now = Date.now()
			const DAY_MS = 24 * 60 * 60 * 1000
			if (now - lastTcTokenPruneTs >= DAY_MS) {
				lastTcTokenPruneTs = now
				void pruneExpiredTcTokens()
			}
		}
	})

	registerSocketEndHandler(() => {
		timedOutCallMetadata.close()
		if (!config.msgRetryCounterCache && msgRetryCache.close) {
			msgRetryCache.close()
		}

		if (!config.callOfferCache && callOfferCache.close) {
			callOfferCache.close()
		}

		identityAssertDebounce.close()
		sendActiveReceipts = false
	})

	async function pruneExpiredTcTokens() {
		try {
			await tcTokenIndexLoaded

			// Union with the persisted index picks up JIDs added by other layers
			// (history sync) without needing inter-module wiring.
			const persisted = await readTcTokenIndex(authState.keys)
			const allJids = new Set<string>(tcTokenKnownJids)
			for (const jid of persisted) allJids.add(jid)
			if (!allJids.size) return

			const jids = [...allJids]
			const allTokens = await authState.keys.get('tctoken', jids)

			type TcTokenWriteValue = null | { token: Buffer; timestamp?: string; senderTimestamp?: number }
			const writes: { [jid: string]: TcTokenWriteValue } = {}
			const survivors = new Set<string>()
			let mutated = 0

			for (const jid of jids) {
				const entry = allTokens[jid]
				if (!entry) {
					// Tracked but nothing in store — drop from index.
					mutated++
					continue
				}

				const hasPeerToken = !!entry.token?.length
				const peerTokenExpired = hasPeerToken && isTcTokenExpired(entry.timestamp)
				const hasSenderTs = entry.senderTimestamp !== undefined
				const senderTsExpired = hasSenderTs && isTcTokenExpired(entry.senderTimestamp)
				const keepPeerToken = hasPeerToken && !peerTokenExpired
				const keepSenderTs = hasSenderTs && !senderTsExpired

				if (!keepPeerToken && !keepSenderTs) {
					writes[jid] = null
					mutated++
				} else if (peerTokenExpired && keepSenderTs) {
					writes[jid] = { token: Buffer.alloc(0), senderTimestamp: entry.senderTimestamp }
					survivors.add(jid)
					mutated++
				} else {
					survivors.add(jid)
				}
			}

			if (mutated === 0) return

			await authState.keys.set({
				tctoken: {
					...writes,
					[TC_TOKEN_INDEX_KEY]: {
						token: Buffer.from(JSON.stringify([...survivors]))
					}
				}
			})

			tcTokenKnownJids.clear()
			for (const jid of survivors) tcTokenKnownJids.add(jid)

			logger.debug({ mutated, remaining: survivors.size }, 'pruned expired tctokens')
		} catch (err: any) {
			logger.warn({ err: err?.message }, 'failed to prune expired tctokens')
		}
	}

	return {
		...sock,
		sendMessageAck,
		sendRetryRequest,
		rejectCall,
		acceptCall,
		terminateCall,
		fetchMessageHistory,
		requestPlaceholderResend,
		messageRetryManager
	}
}
