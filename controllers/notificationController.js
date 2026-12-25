const { supabaseAdmin } = require('../config/supabase');
const { pageOf, pagedRows } = require('../utils/listPaging');
const { 
  successResponse, 
  errorResponse 
} = require('../utils/helpers');

/**
 * Whose notices a therapist reads: notices belong to a login (users.id), and a therapist signs in with
 * the id of their own table. Asked for by that id, the list was empty for everybody.
 */
async function inboxOf(req) {
  if (req.user.role !== 'psychologist') return req.user.id;
  const { data, error } = await supabaseAdmin.from('psychologists').select('user_id').eq('id', req.user.id).maybeSingle();
  if (error) throw error;
  return data?.user_id || req.user.id;
}

// Get notifications for psychologist
const getNotifications = async (req, res) => {
  try {
    const inbox = await inboxOf(req);
    const { unread_only = false } = req.query;
    const { page, limit, from, to } = pageOf(req.query, 20);

    console.log('📄 Fetching notifications for psychologist');

    const list = (opts) => {
      let query = supabaseAdmin
        .from('notifications')
        .select('*', opts)
        .eq('user_id', inbox);

      // Filter for unread only if requested
      if (unread_only === 'true') {
        query = query.eq('is_read', false);
      }
      return query.order('created_at', { ascending: false }).order('id');
    };
    const { data: notifications, error, count } = await pagedRows(list, { from, to });

    if (error) {
      console.error('Get notifications error:', error);
      return res.status(500).json(
        errorResponse('Failed to fetch notifications')
      );
    }

    // Format notifications
    const formattedNotifications = notifications.map(notification => ({
      ...notification,
      client_name: notification.message?.includes('has rescheduled') ? notification.message.split(' has rescheduled')[0] : null
    }));

    res.json(
      successResponse({
        notifications: formattedNotifications,
        pagination: {
          page: parseInt(page),
          limit: parseInt(limit),
          total: count,
          unread_only: unread_only === 'true'
        }
      })
    );

  } catch (error) {
    console.error('Get notifications error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching notifications')
    );
  }
};

// Mark notification as read
const markAsRead = async (req, res) => {
  try {
    const { notificationId } = req.params;
    const inbox = await inboxOf(req);

    console.log('✅ Marking notification as read');

    // Verify notification belongs to this psychologist
    // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
    const { data: notification, error: fetchError } = await supabaseAdmin
      .from('notifications')
      .select('id, user_id')
      .eq('id', notificationId)
      .eq('user_id', inbox)
      .single();

    if (fetchError || !notification) {
      return res.status(404).json(
        errorResponse('Notification not found or access denied')
      );
    }

    // Mark as read
    // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
    const { data: updatedNotification, error: updateError } = await supabaseAdmin
      .from('notifications')
      .update({ 
        is_read: true,
        updated_at: new Date().toISOString()
      })
      .eq('id', notificationId)
      .select('*')
      .single();

    if (updateError) {
      console.error('Mark notification as read error:', updateError.code || updateError.message);
      return res.status(500).json(
        errorResponse('Failed to mark notification as read')
      );
    }

    res.json(
      successResponse(updatedNotification, 'Notification marked as read')
    );

  } catch (error) {
    console.error('Mark notification as read error:', error);
    res.status(500).json(
      errorResponse('Internal server error while marking notification as read')
    );
  }
};

// Mark all notifications as read
const markAllAsRead = async (req, res) => {
  try {
    const inbox = await inboxOf(req);

    console.log('✅ Marking all notifications as read for psychologist');

    // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
    const { data: updatedNotifications, error } = await supabaseAdmin
      .from('notifications')
      .update({ 
        is_read: true,
        updated_at: new Date().toISOString()
      })
      .eq('user_id', inbox)
      .eq('is_read', false)
      .select('*');

    if (error) {
      console.error('Mark all notifications as read error:', error);
      return res.status(500).json(
        errorResponse('Failed to mark all notifications as read')
      );
    }

    res.json(
      successResponse({
        updated_count: updatedNotifications.length,
        notifications: updatedNotifications
      }, `${updatedNotifications.length} notifications marked as read`)
    );

  } catch (error) {
    console.error('Mark all notifications as read error:', error);
    res.status(500).json(
      errorResponse('Internal server error while marking all notifications as read')
    );
  }
};

// Get unread notification count
const getUnreadCount = async (req, res) => {
  try {
    const inbox = await inboxOf(req);

    const { data: notifications, error } = await supabaseAdmin
      .from('notifications')
      .select('id')
      .eq('user_id', inbox)
      .eq('is_read', false);

    if (error) {
      console.error('Get unread count error:', error);
      return res.status(500).json(
        errorResponse('Failed to get unread notification count')
      );
    }

    res.json(
      successResponse({
        unread_count: notifications.length
      })
    );

  } catch (error) {
    console.error('Get unread count error:', error);
    res.status(500).json(
      errorResponse('Internal server error while getting unread count')
    );
  }
};

// Delete notification
const deleteNotification = async (req, res) => {
  try {
    const { notificationId } = req.params;
    const inbox = await inboxOf(req);

    console.log('🗑️ Deleting notification');

    // Verify notification belongs to this psychologist and delete
    const { error } = await supabaseAdmin
      .from('notifications')
      .delete()
      .eq('id', notificationId)
      .eq('user_id', inbox);

    if (error) {
      console.error('Delete notification error:', error);
      return res.status(500).json(
        errorResponse('Failed to delete notification')
      );
    }

    res.json(
      successResponse(null, 'Notification deleted successfully')
    );

  } catch (error) {
    console.error('Delete notification error:', error);
    res.status(500).json(
      errorResponse('Internal server error while deleting notification')
    );
  }
};

// Get notifications for client
const getClientNotifications = async (req, res) => {
  try {
    const clientId = req.user.id;
    const { unread_only = false } = req.query;
    const { page, limit, from, to } = pageOf(req.query, 20);

    console.log('📄 Fetching notifications for client');

    const list = (opts) => {
      let query = supabaseAdmin
        .from('notifications')
        .select('*', opts)
        .eq('user_id', clientId);

      // Filter for unread only if requested
      if (unread_only === 'true') {
        query = query.eq('is_read', false);
      }
      return query.order('created_at', { ascending: false }).order('id');
    };
    const { data: notifications, error, count } = await pagedRows(list, { from, to });

    if (error) {
      console.error('Get client notifications error:', error);
      return res.status(500).json(
        errorResponse('Failed to fetch notifications')
      );
    }

    res.json(
      successResponse({
        notifications: notifications || [],
        pagination: {
          page: parseInt(page),
          limit: parseInt(limit),
          total: count,
          unread_only: unread_only === 'true'
        }
      })
    );

  } catch (error) {
    console.error('Get client notifications error:', error);
    res.status(500).json(
      errorResponse('Internal server error while fetching notifications')
    );
  }
};

// Get unread notification count for client
const getClientUnreadCount = async (req, res) => {
  try {
    const clientId = req.user.id;

    const { data: notifications, error } = await supabaseAdmin
      .from('notifications')
      .select('id')
      .eq('user_id', clientId)
      .eq('is_read', false);

    if (error) {
      console.error('Get client unread count error:', error);
      return res.status(500).json(
        errorResponse('Failed to get unread notification count')
      );
    }

    res.json(
      successResponse({
        unread_count: notifications.length
      })
    );

  } catch (error) {
    console.error('Get client unread count error:', error);
    res.status(500).json(
      errorResponse('Internal server error while getting unread count')
    );
  }
};

// Mark client notification as read
const markClientNotificationAsRead = async (req, res) => {
  try {
    const { notificationId } = req.params;
    const clientId = req.user.id;

    console.log('✅ Marking client notification as read');

    // Verify notification belongs to this client
    // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
    const { data: notification, error: fetchError } = await supabaseAdmin
      .from('notifications')
      .select('id, user_id')
      .eq('id', notificationId)
      .eq('user_id', clientId)
      .single();

    if (fetchError || !notification) {
      return res.status(404).json(
        errorResponse('Notification not found or access denied')
      );
    }

    // Mark as read
    // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
    const { data: updatedNotification, error: updateError } = await supabaseAdmin
      .from('notifications')
      .update({ 
        is_read: true,
        updated_at: new Date().toISOString()
      })
      .eq('id', notificationId)
      .select('*')
      .single();

    if (updateError) {
      console.error('Mark client notification as read error:', updateError.code || updateError.message);
      return res.status(500).json(
        errorResponse('Failed to mark notification as read')
      );
    }

    res.json(
      successResponse(updatedNotification, 'Notification marked as read')
    );

  } catch (error) {
    console.error('Mark client notification as read error:', error);
    res.status(500).json(
      errorResponse('Internal server error while marking notification as read')
    );
  }
};

// Mark all client notifications as read
const markAllClientNotificationsAsRead = async (req, res) => {
  try {
    const clientId = req.user.id;

    console.log('✅ Marking all client notifications as read');

    // Use supabaseAdmin to bypass RLS (backend service, proper auth already handled)
    const { data: updatedNotifications, error } = await supabaseAdmin
      .from('notifications')
      .update({ 
        is_read: true,
        updated_at: new Date().toISOString()
      })
      .eq('user_id', clientId)
      .eq('is_read', false)
      .select('*');

    if (error) {
      console.error('Mark all client notifications as read error:', error);
      return res.status(500).json(
        errorResponse('Failed to mark all notifications as read')
      );
    }

    res.json(
      successResponse({
        updated_count: updatedNotifications.length,
        notifications: updatedNotifications
      }, `${updatedNotifications.length} notifications marked as read`)
    );

  } catch (error) {
    console.error('Mark all client notifications as read error:', error);
    res.status(500).json(
      errorResponse('Internal server error while marking all notifications as read')
    );
  }
};

// Delete client notification
const deleteClientNotification = async (req, res) => {
  try {
    const { notificationId } = req.params;
    const clientId = req.user.id;

    console.log('🗑️ Deleting client notification');

    // Verify notification belongs to this client and delete
    const { error } = await supabaseAdmin
      .from('notifications')
      .delete()
      .eq('id', notificationId)
      .eq('user_id', clientId);

    if (error) {
      console.error('Delete client notification error:', error);
      return res.status(500).json(
        errorResponse('Failed to delete notification')
      );
    }

    res.json(
      successResponse(null, 'Notification deleted successfully')
    );

  } catch (error) {
    console.error('Delete client notification error:', error);
    res.status(500).json(
      errorResponse('Internal server error while deleting notification')
    );
  }
};

module.exports = {
  getNotifications,
  getUnreadCount,
  markAsRead,
  markAllAsRead,
  deleteNotification,
  getClientNotifications,
  getClientUnreadCount,
  markClientNotificationAsRead,
  markAllClientNotificationsAsRead,
  deleteClientNotification
};


