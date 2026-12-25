const { supabaseAdmin } = require('../config/supabase');
const { successResponse, errorResponse } = require('../utils/helpers');
const { fail } = require('../utils/envelope');
const logger = require('../utils/logger');
const { A: AUDIT } = require('../utils/auditActions');
const { logClinicalRead } = require('../utils/clinicalReadAudit');

/**
 * Who may open a therapy chat (story 11.1, requirement 1; SB-03; AD-14). Denied by default:
 * only the conversation's client and therapist, plus admin and superadmin (kept, held for
 * the user: their reads of a conversation's messages are audited, requirement 9). Every
 * other role (operations, finance, hr, marketing, staff, anything new) gets 403 before
 * anything is read or written.
 */
const CHAT_ROLES = ['client', 'psychologist'];
const CHAT_OVERSIGHT_ROLES = ['admin', 'superadmin'];
const mayUseChats = (role) => CHAT_ROLES.includes(role) || CHAT_OVERSIGHT_ROLES.includes(role);
const denyChat = (res) => fail(res, 403, 'Access denied', 'FORBIDDEN');

/**
 * 'party' when the caller is the row's client or therapist, 'oversight' for admin and
 * superadmin, null when denied (or { notFound: true } when the client has no profile).
 * `row` is a conversation or a session: both carry client_id and psychologist_id.
 */
async function chatAccess(req, row) {
  const role = req.user && req.user.role;
  if (role === 'client') {
    const clientId = await resolveClientId(req);
    if (!clientId) return { notFound: true };
    return row.client_id === clientId ? 'party' : null;
  }
  if (role === 'psychologist') return row.psychologist_id === req.user.id ? 'party' : null;
  if (CHAT_OVERSIGHT_ROLES.includes(role)) return 'oversight';
  return null;
}

/**
 * Resolve client ID from request user
 * @param {Object} req - Express request object
 * @returns {Promise<string|null>} - Resolved client ID or null if not found
 */
async function resolveClientId(req) {
  const userId = req.user?.id;
  if (!userId) {
    return null;
  }

  // Use client_id if available (new system)
  let clientId = req.user.client_id || userId;

  // If still not found or equals userId, try to lookup client by user_id
  if (!clientId || clientId === userId) {
    const { data: clientData, error: clientDataError } = await supabaseAdmin
      .from('clients')
      .select('id')
      .eq('user_id', userId)
      .single();

    if (!clientDataError && clientData) {
      clientId = clientData.id;
    } else {
      // Not found or error
      return null;
    }
  }

  return clientId;
}

// Get user conversations
const getConversations = async (req, res) => {
  try {
    const userId = req.user.id;
    const userRole = req.user.role;

    let conversations;
    if (userRole === 'client') {
      const clientId = await resolveClientId(req);
      if (!clientId) {
        return res.status(404).json(errorResponse('Client profile not found'));
      }


      // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
      const { data, error } = await supabaseAdmin
        .from('conversations')
        .select(`
          *,
          psychologist:psychologists(first_name, last_name, email, cover_image_url),
          session:sessions(scheduled_date, scheduled_time, status),
          messages:messages(count)
        `)
        .eq('client_id', clientId)
        .eq('is_active', true)
        .order('last_message_at', { ascending: false });

      if (error) throw error;
      conversations = data;
    } else if (userRole === 'psychologist') {
      // Get psychologist conversations
      // Use supabaseAdmin to bypass RLS (backend has proper auth/authorization)
      const { data, error } = await supabaseAdmin
        .from('conversations')
        .select(`
          *,
          client:clients(first_name, last_name, child_name, child_age),
          session:sessions(scheduled_date, scheduled_time, status),
          messages:messages(count)
        `)
        .eq('psychologist_id', userId)
        .eq('is_active', true)
        .order('last_message_at', { ascending: false });

      if (error) throw error;
      conversations = data;
    }

    res.json(successResponse('Conversations retrieved successfully', { conversations }));
  } catch (error) {
    logger.error({ event: 'messages.conversations-failed', err: error }, 'Error getting conversations');
    res.status(500).json(errorResponse('Failed to get conversations'));
  }
};

// Get messages for a conversation
const getMessages = async (req, res) => {
  try {
    if (!mayUseChats(req.user.role)) return denyChat(res);
    const { conversationId } = req.params;

    // Use supabaseAdmin to bypass RLS (backend service, access checked below)
    const { data: conversation, error: convError } = await supabaseAdmin
      .from('conversations')
      .select('*')
      .eq('id', conversationId)
      .single();

    if (convError || !conversation) {
      return res.status(404).json(errorResponse('Conversation not found'));
    }

    const access = await chatAccess(req, conversation);
    if (access && access.notFound) return res.status(404).json(errorResponse('Client profile not found'));
    if (!access) return denyChat(res);

    const messages = await require('../utils/fetchAll').fetchAll(() => supabaseAdmin
      .from('messages')
      .select('*')
      .eq('conversation_id', conversationId)
      .order('id'), { order: [['created_at']] });

    // Someone outside the conversation read it (requirement 9): who, which conversation, when.
    if (access === 'oversight') {
      await logClinicalRead(req, AUDIT.CONVERSATION_MESSAGES_READ, 'conversation', conversationId, {
        messages: (messages || []).length,
      });
    }

    res.json(successResponse('Messages retrieved successfully', { messages }));
  } catch (error) {
    logger.error({ event: 'messages.read-failed', err: error }, 'Error getting messages');
    res.status(500).json(errorResponse('Failed to get messages'));
  }
};

// Send a message
const sendMessage = async (req, res) => {
  try {
    if (!mayUseChats(req.user.role)) return denyChat(res);
    const { conversationId } = req.params;
    const { content, messageType = 'text' } = req.body;
    const userId = req.user.id;
    const userRole = req.user.role;

    if (!content || content.trim() === '') {
      return res.status(400).json(errorResponse('Message content is required'));
    }

    const { data: conversation, error: convError } = await supabaseAdmin
      .from('conversations')
      .select('id, client_id, psychologist_id')
      .eq('id', conversationId)
      .single();

    if (convError || !conversation) {
      return res.status(404).json(errorResponse('Conversation not found'));
    }

    const access = await chatAccess(req, conversation);
    if (access && access.notFound) return res.status(404).json(errorResponse('Client profile not found'));
    if (!access) return denyChat(res);

    const { data: message, error } = await supabaseAdmin
      .from('messages')
      .insert([{
        conversation_id: conversationId,
        sender_id: userId,
        sender_type: userRole,
        content: content.trim(),
        message_type: messageType
      }])
      .select('*')
      .single();

    if (error) throw error;

    // Update conversation last_message_at (non-blocking)
    supabaseAdmin
      .from('conversations')
      .update({ last_message_at: new Date().toISOString() })
      .eq('id', conversationId)
      .then(() => {}, (err) => logger.warn({ event: 'messages.timestamp-failed', err, conversationId }, 'Failed to update conversation timestamp'));

    res.json(successResponse('Message sent successfully', { message }));
  } catch (error) {
    logger.error({ event: 'messages.send-failed', conversationId: req.params.conversationId, err: error.code ? { code: error.code } : error }, 'Error sending message');
    res.status(500).json(errorResponse('Failed to send message'));
  }
};

// Mark messages as read
const markAsRead = async (req, res) => {
  try {
    if (!mayUseChats(req.user.role)) return denyChat(res);
    const { conversationId } = req.params;
    const userRole = req.user.role;

    const { data: conversation, error: convError } = await supabaseAdmin
      .from('conversations')
      .select('*')
      .eq('id', conversationId)
      .single();

    if (convError || !conversation) {
      return res.status(404).json(errorResponse('Conversation not found'));
    }

    const access = await chatAccess(req, conversation);
    if (access && access.notFound) return res.status(404).json(errorResponse('Client profile not found'));
    if (!access) return denyChat(res);

    const { error } = await supabaseAdmin
      .from('messages')
      .update({ is_read: true })
      .eq('conversation_id', conversationId)
      .neq('sender_type', userRole);

    if (error) throw error;

    res.json(successResponse('Messages marked as read'));
  } catch (error) {
    logger.error({ event: 'messages.mark-read-failed', err: error }, 'Error marking messages as read');
    res.status(500).json(errorResponse('Failed to mark messages as read'));
  }
};

// Create new conversation (from a session)
const createConversation = async (req, res) => {
  try {
    if (!mayUseChats(req.user.role)) return denyChat(res);
    const { sessionId } = req.body;

    if (!sessionId) {
      return res.status(400).json(errorResponse('Session ID is required'));
    }

    const { data: session, error: sessionError } = await supabaseAdmin
      .from('sessions')
      .select('client_id, psychologist_id')
      .eq('id', sessionId)
      .single();

    if (sessionError || !session) {
      return res.status(404).json(errorResponse('Session not found'));
    }

    const access = await chatAccess(req, session);
    if (access && access.notFound) return res.status(404).json(errorResponse('Client profile not found'));
    if (!access) return denyChat(res);

    // Check if conversation already exists
    const { data: existingConversation } = await supabaseAdmin
      .from('conversations')
      .select('id')
      .eq('client_id', session.client_id)
      .eq('psychologist_id', session.psychologist_id)
      .eq('session_id', sessionId)
      .single();

    if (existingConversation) {
      return res.json(successResponse('Conversation already exists', { conversationId: existingConversation.id }));
    }

    const { data: conversation, error } = await supabaseAdmin
      .from('conversations')
      .insert([{
        client_id: session.client_id,
        psychologist_id: session.psychologist_id,
        session_id: sessionId
      }])
      .select('*')
      .single();

    if (error) throw error;

    res.json(successResponse('Conversation created successfully', { conversation }));
  } catch (error) {
    logger.error({ event: 'messages.create-conversation-failed', err: error }, 'Error creating conversation');
    res.status(500).json(errorResponse('Failed to create conversation'));
  }
};

module.exports = {
  getConversations,
  getMessages,
  sendMessage,
  markAsRead,
  createConversation
};
