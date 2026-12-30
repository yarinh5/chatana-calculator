export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "14.17";
  };
  public: {
    Tables: {
      event_budget_plans: {
        Row: {
          amount: number;
          created_at: string;
          event_id: string;
          updated_at: string;
          version: number;
        };
        ComputedFields: never;
        Insert: {
          amount: number;
          created_at?: string;
          event_id: string;
          updated_at?: string;
          version?: number;
        };
        Update: {
          amount?: number;
          created_at?: string;
          event_id?: string;
          updated_at?: string;
          version?: number;
        };
        Relationships: [
          {
            foreignKeyName: "event_budget_plans_event_id_fkey";
            columns: ["event_id"];
            isOneToOne: true;
            referencedRelation: "events";
            referencedColumns: ["id"];
          },
        ];
      };
      event_documents: {
        Row: {
          category: string;
          created_at: string;
          created_by: string | null;
          event_id: string;
          expense_id: string | null;
          file_name: string;
          file_size: number;
          id: string;
          mime_type: string;
          note: string | null;
          object_path: string;
          payment_id: string | null;
          state: string;
          title: string;
          updated_at: string;
          vendor_id: string | null;
        };
        ComputedFields: never;
        Insert: {
          category: string;
          created_at?: string;
          created_by?: string | null;
          event_id: string;
          expense_id?: string | null;
          file_name: string;
          file_size: number;
          id: string;
          mime_type: string;
          note?: string | null;
          object_path: string;
          payment_id?: string | null;
          state?: string;
          title: string;
          updated_at?: string;
          vendor_id?: string | null;
        };
        Update: {
          category?: string;
          created_at?: string;
          created_by?: string | null;
          event_id?: string;
          expense_id?: string | null;
          file_name?: string;
          file_size?: number;
          id?: string;
          mime_type?: string;
          note?: string | null;
          object_path?: string;
          payment_id?: string | null;
          state?: string;
          title?: string;
          updated_at?: string;
          vendor_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "event_documents_created_by_fkey";
            columns: ["created_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "event_documents_event_id_fkey";
            columns: ["event_id"];
            isOneToOne: false;
            referencedRelation: "events";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "event_documents_expense_id_fkey";
            columns: ["expense_id"];
            isOneToOne: false;
            referencedRelation: "expenses";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "event_documents_payment_id_fkey";
            columns: ["payment_id"];
            isOneToOne: false;
            referencedRelation: "expense_payments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "event_documents_vendor_id_fkey";
            columns: ["vendor_id"];
            isOneToOne: false;
            referencedRelation: "vendors";
            referencedColumns: ["id"];
          },
        ];
      };
      event_invitations: {
        Row: {
          accepted_at: string | null;
          accepted_by: string | null;
          created_at: string;
          created_by: string | null;
          email: string;
          event_id: string;
          expires_at: string;
          id: string;
          revoked_at: string | null;
          role: Database["public"]["Enums"]["workspace_role"];
          status: Database["public"]["Enums"]["workspace_invitation_status"];
          token_hash: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          accepted_at?: string | null;
          accepted_by?: string | null;
          created_at?: string;
          created_by?: string | null;
          email: string;
          event_id: string;
          expires_at?: string;
          id?: string;
          revoked_at?: string | null;
          role: Database["public"]["Enums"]["workspace_role"];
          status?: Database["public"]["Enums"]["workspace_invitation_status"];
          token_hash: string;
          updated_at?: string;
        };
        Update: {
          accepted_at?: string | null;
          accepted_by?: string | null;
          created_at?: string;
          created_by?: string | null;
          email?: string;
          event_id?: string;
          expires_at?: string;
          id?: string;
          revoked_at?: string | null;
          role?: Database["public"]["Enums"]["workspace_role"];
          status?: Database["public"]["Enums"]["workspace_invitation_status"];
          token_hash?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "event_invitations_accepted_by_fkey";
            columns: ["accepted_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "event_invitations_created_by_fkey";
            columns: ["created_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "event_invitations_event_id_fkey";
            columns: ["event_id"];
            isOneToOne: false;
            referencedRelation: "events";
            referencedColumns: ["id"];
          },
        ];
      };
      event_members: {
        Row: {
          created_at: string;
          event_id: string;
          id: string;
          invited_by: string | null;
          role: Database["public"]["Enums"]["workspace_role"];
          updated_at: string;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          event_id: string;
          id?: string;
          invited_by?: string | null;
          role: Database["public"]["Enums"]["workspace_role"];
          updated_at?: string;
          user_id: string;
        };
        Update: {
          created_at?: string;
          event_id?: string;
          id?: string;
          invited_by?: string | null;
          role?: Database["public"]["Enums"]["workspace_role"];
          updated_at?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "event_members_event_id_fkey";
            columns: ["event_id"];
            isOneToOne: false;
            referencedRelation: "events";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "event_members_invited_by_fkey";
            columns: ["invited_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "event_members_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
        ];
      };
      events: {
        Row: {
          created_at: string;
          event_name: string;
          id: string;
          owner_id: string;
          updated_at: string;
          wedding_date: string | null;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          event_name?: string;
          id?: string;
          owner_id: string;
          updated_at?: string;
          wedding_date?: string | null;
        };
        Update: {
          created_at?: string;
          event_name?: string;
          id?: string;
          owner_id?: string;
          updated_at?: string;
          wedding_date?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "events_owner_id_fkey";
            columns: ["owner_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
        ];
      };
      expense_budget_targets: {
        Row: {
          amount: number;
          created_at: string;
          expense_id: string;
          updated_at: string;
          version: number;
        };
        ComputedFields: never;
        Insert: {
          amount: number;
          created_at?: string;
          expense_id: string;
          updated_at?: string;
          version?: number;
        };
        Update: {
          amount?: number;
          created_at?: string;
          expense_id?: string;
          updated_at?: string;
          version?: number;
        };
        Relationships: [
          {
            foreignKeyName: "expense_budget_targets_expense_id_fkey";
            columns: ["expense_id"];
            isOneToOne: true;
            referencedRelation: "expenses";
            referencedColumns: ["id"];
          },
        ];
      };
      expense_payments: {
        Row: {
          amount: number;
          created_at: string;
          expense_id: string;
          id: string;
          note: string | null;
          payment_date: string;
          payment_method: string;
          payment_type: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          amount?: number;
          created_at?: string;
          expense_id: string;
          id?: string;
          note?: string | null;
          payment_date?: string;
          payment_method?: string;
          payment_type?: string;
          updated_at?: string;
        };
        Update: {
          amount?: number;
          created_at?: string;
          expense_id?: string;
          id?: string;
          note?: string | null;
          payment_date?: string;
          payment_method?: string;
          payment_type?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "expense_payments_expense_id_fkey";
            columns: ["expense_id"];
            isOneToOne: false;
            referencedRelation: "expenses";
            referencedColumns: ["id"];
          },
        ];
      };
      expenses: {
        Row: {
          balance_date: string | null;
          category: string;
          created_at: string;
          deposit_date: string | null;
          deposit_percent: number;
          event_id: string;
          id: string;
          meal_price: number | null;
          name: string;
          position: number;
          price: number;
          requires_deposit: boolean;
          updated_at: string;
          vendor_id: string | null;
        };
        ComputedFields: never;
        Insert: {
          balance_date?: string | null;
          category: string;
          created_at?: string;
          deposit_date?: string | null;
          deposit_percent?: number;
          event_id: string;
          id?: string;
          meal_price?: number | null;
          name: string;
          position?: number;
          price?: number;
          requires_deposit?: boolean;
          updated_at?: string;
          vendor_id?: string | null;
        };
        Update: {
          balance_date?: string | null;
          category?: string;
          created_at?: string;
          deposit_date?: string | null;
          deposit_percent?: number;
          event_id?: string;
          id?: string;
          meal_price?: number | null;
          name?: string;
          position?: number;
          price?: number;
          requires_deposit?: boolean;
          updated_at?: string;
          vendor_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "expenses_event_id_fkey";
            columns: ["event_id"];
            isOneToOne: false;
            referencedRelation: "events";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "expenses_vendor_id_fkey";
            columns: ["vendor_id"];
            isOneToOne: false;
            referencedRelation: "vendors";
            referencedColumns: ["id"];
          },
        ];
      };
      guest_categories: {
        Row: {
          color: string;
          created_at: string;
          event_id: string;
          id: string;
          name: string;
          sort_order: number;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          color?: string;
          created_at?: string;
          event_id: string;
          id?: string;
          name: string;
          sort_order?: number;
          updated_at?: string;
        };
        Update: {
          color?: string;
          created_at?: string;
          event_id?: string;
          id?: string;
          name?: string;
          sort_order?: number;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "guest_categories_event_id_fkey";
            columns: ["event_id"];
            isOneToOne: false;
            referencedRelation: "events";
            referencedColumns: ["id"];
          },
        ];
      };
      guest_gifts: {
        Row: {
          amount: number;
          check_due_on: string | null;
          created_at: string;
          deposit_status: string;
          deposited_on: string | null;
          event_id: string;
          guest_id: string;
          id: string;
          legacy_slot: boolean;
          member_id: string | null;
          notes: string | null;
          payment_method: string | null;
          received_on: string | null;
          updated_at: string;
          version: number;
        };
        ComputedFields: never;
        Insert: {
          amount: number;
          check_due_on?: string | null;
          created_at?: string;
          deposit_status?: string;
          deposited_on?: string | null;
          event_id: string;
          guest_id: string;
          id?: string;
          legacy_slot?: boolean;
          member_id?: string | null;
          notes?: string | null;
          payment_method?: string | null;
          received_on?: string | null;
          updated_at?: string;
          version?: number;
        };
        Update: {
          amount?: number;
          check_due_on?: string | null;
          created_at?: string;
          deposit_status?: string;
          deposited_on?: string | null;
          event_id?: string;
          guest_id?: string;
          id?: string;
          legacy_slot?: boolean;
          member_id?: string | null;
          notes?: string | null;
          payment_method?: string | null;
          received_on?: string | null;
          updated_at?: string;
          version?: number;
        };
        Relationships: [
          {
            foreignKeyName: "guest_gifts_guest_fk";
            columns: ["event_id", "guest_id"];
            isOneToOne: false;
            referencedRelation: "guests";
            referencedColumns: ["event_id", "id"];
          },
          {
            foreignKeyName: "guest_gifts_member_fk";
            columns: ["guest_id", "member_id"];
            isOneToOne: false;
            referencedRelation: "guest_members";
            referencedColumns: ["guest_id", "id"];
          },
        ];
      };
      guest_import_requests: {
        Row: {
          actor_id: string;
          created_at: string;
          event_id: string;
          guest_id: string | null;
          payload_expires_at: string;
          payload_hash: string | null;
          request_hash: string;
        };
        ComputedFields: never;
        Insert: {
          actor_id: string;
          created_at?: string;
          event_id: string;
          guest_id?: string | null;
          payload_expires_at?: string;
          payload_hash?: string | null;
          request_hash: string;
        };
        Update: {
          actor_id?: string;
          created_at?: string;
          event_id?: string;
          guest_id?: string | null;
          payload_expires_at?: string;
          payload_hash?: string | null;
          request_hash?: string;
        };
        Relationships: [
          {
            foreignKeyName: "guest_import_requests_event_id_fkey";
            columns: ["event_id"];
            isOneToOne: false;
            referencedRelation: "events";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "guest_import_requests_guest_id_fkey";
            columns: ["guest_id"];
            isOneToOne: false;
            referencedRelation: "guests";
            referencedColumns: ["id"];
          },
        ];
      };
      guest_members: {
        Row: {
          accessibility_notes: string | null;
          age_group: string | null;
          created_at: string;
          dietary_notes: string | null;
          full_name: string | null;
          guest_id: string;
          id: string;
          meal_preference: string | null;
          position: number;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          accessibility_notes?: string | null;
          age_group?: string | null;
          created_at?: string;
          dietary_notes?: string | null;
          full_name?: string | null;
          guest_id: string;
          id?: string;
          meal_preference?: string | null;
          position?: number;
          updated_at?: string;
        };
        Update: {
          accessibility_notes?: string | null;
          age_group?: string | null;
          created_at?: string;
          dietary_notes?: string | null;
          full_name?: string | null;
          guest_id?: string;
          id?: string;
          meal_preference?: string | null;
          position?: number;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "guest_members_guest_id_fkey";
            columns: ["guest_id"];
            isOneToOne: false;
            referencedRelation: "guests";
            referencedColumns: ["id"];
          },
        ];
      };
      guest_recipient_names: {
        Row: {
          event_id: string;
          first_name: string;
          guest_id: string;
          phone_snapshot: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          event_id: string;
          first_name: string;
          guest_id: string;
          phone_snapshot: string;
          updated_at?: string;
        };
        Update: {
          event_id?: string;
          first_name?: string;
          guest_id?: string;
          phone_snapshot?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "guest_recipient_names_guest_fk";
            columns: ["event_id", "guest_id"];
            isOneToOne: true;
            referencedRelation: "guests";
            referencedColumns: ["event_id", "id"];
          },
        ];
      };
      guest_rsvp_events: {
        Row: {
          action: string;
          actor_id: string | null;
          created_at: string;
          details: NonNullable<Json>;
          event_id: string;
          guest_id: string | null;
          id: string;
          new_confirmed_count: number | null;
          new_status: Database["public"]["Enums"]["rsvp_status"] | null;
          previous_confirmed_count: number | null;
          previous_status: Database["public"]["Enums"]["rsvp_status"] | null;
          source: string;
        };
        ComputedFields: never;
        Insert: {
          action: string;
          actor_id?: string | null;
          created_at?: string;
          details?: NonNullable<Json>;
          event_id: string;
          guest_id?: string | null;
          id?: string;
          new_confirmed_count?: number | null;
          new_status?: Database["public"]["Enums"]["rsvp_status"] | null;
          previous_confirmed_count?: number | null;
          previous_status?: Database["public"]["Enums"]["rsvp_status"] | null;
          source: string;
        };
        Update: {
          action?: string;
          actor_id?: string | null;
          created_at?: string;
          details?: NonNullable<Json>;
          event_id?: string;
          guest_id?: string | null;
          id?: string;
          new_confirmed_count?: number | null;
          new_status?: Database["public"]["Enums"]["rsvp_status"] | null;
          previous_confirmed_count?: number | null;
          previous_status?: Database["public"]["Enums"]["rsvp_status"] | null;
          source?: string;
        };
        Relationships: [
          {
            foreignKeyName: "guest_rsvp_events_actor_id_fkey";
            columns: ["actor_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "guest_rsvp_events_event_id_fkey";
            columns: ["event_id"];
            isOneToOne: false;
            referencedRelation: "events";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "guest_rsvp_events_guest_id_fkey";
            columns: ["guest_id"];
            isOneToOne: false;
            referencedRelation: "guests";
            referencedColumns: ["id"];
          },
        ];
      };
      guest_rsvp_links: {
        Row: {
          created_at: string;
          created_by: string | null;
          expires_at: string;
          guest_id: string;
          id: string;
          last_used_at: string | null;
          revoked_at: string | null;
          token_hash: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          created_by?: string | null;
          expires_at: string;
          guest_id: string;
          id?: string;
          last_used_at?: string | null;
          revoked_at?: string | null;
          token_hash: string;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          created_by?: string | null;
          expires_at?: string;
          guest_id?: string;
          id?: string;
          last_used_at?: string | null;
          revoked_at?: string | null;
          token_hash?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "guest_rsvp_links_created_by_fkey";
            columns: ["created_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "guest_rsvp_links_guest_id_fkey";
            columns: ["guest_id"];
            isOneToOne: false;
            referencedRelation: "guests";
            referencedColumns: ["id"];
          },
        ];
      };
      guest_rsvps: {
        Row: {
          confirmed_count: number | null;
          created_at: string;
          dietary_notes: string | null;
          guest_id: string;
          last_contact_at: string | null;
          last_reminder_at: string | null;
          note: string | null;
          responded_at: string | null;
          sent_at: string | null;
          status: Database["public"]["Enums"]["rsvp_status"];
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          confirmed_count?: number | null;
          created_at?: string;
          dietary_notes?: string | null;
          guest_id: string;
          last_contact_at?: string | null;
          last_reminder_at?: string | null;
          note?: string | null;
          responded_at?: string | null;
          sent_at?: string | null;
          status?: Database["public"]["Enums"]["rsvp_status"];
          updated_at?: string;
        };
        Update: {
          confirmed_count?: number | null;
          created_at?: string;
          dietary_notes?: string | null;
          guest_id?: string;
          last_contact_at?: string | null;
          last_reminder_at?: string | null;
          note?: string | null;
          responded_at?: string | null;
          sent_at?: string | null;
          status?: Database["public"]["Enums"]["rsvp_status"];
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "guest_rsvps_guest_id_fkey";
            columns: ["guest_id"];
            isOneToOne: true;
            referencedRelation: "guests";
            referencedColumns: ["id"];
          },
        ];
      };
      guest_settings: {
        Row: {
          attendance_rate: number;
          avg_envelope_price: number;
          event_id: string;
          id: string;
          reserve: number;
          rsvp_collect_dietary: boolean;
          total_invited: number;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          attendance_rate?: number;
          avg_envelope_price?: number;
          event_id: string;
          id?: string;
          reserve?: number;
          rsvp_collect_dietary?: boolean;
          total_invited?: number;
          updated_at?: string;
        };
        Update: {
          attendance_rate?: number;
          avg_envelope_price?: number;
          event_id?: string;
          id?: string;
          reserve?: number;
          rsvp_collect_dietary?: boolean;
          total_invited?: number;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "guest_settings_event_id_fkey";
            columns: ["event_id"];
            isOneToOne: true;
            referencedRelation: "events";
            referencedColumns: ["id"];
          },
        ];
      };
      guests: {
        Row: {
          arrived: boolean | null;
          arrived_count: number | null;
          created_at: string;
          email: string | null;
          event_id: string;
          full_name: string;
          gift_amount: number;
          group_category: string | null;
          group_size: number;
          id: string;
          needs_transport: boolean;
          notes: string | null;
          payment_method: string | null;
          phone: string | null;
          pickup_location: string | null;
          relationship: string | null;
          side: string | null;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          arrived?: boolean | null;
          arrived_count?: number | null;
          created_at?: string;
          email?: string | null;
          event_id: string;
          full_name: string;
          gift_amount?: number;
          group_category?: string | null;
          group_size?: number;
          id?: string;
          needs_transport?: boolean;
          notes?: string | null;
          payment_method?: string | null;
          phone?: string | null;
          pickup_location?: string | null;
          relationship?: string | null;
          side?: string | null;
          updated_at?: string;
        };
        Update: {
          arrived?: boolean | null;
          arrived_count?: number | null;
          created_at?: string;
          email?: string | null;
          event_id?: string;
          full_name?: string;
          gift_amount?: number;
          group_category?: string | null;
          group_size?: number;
          id?: string;
          needs_transport?: boolean;
          notes?: string | null;
          payment_method?: string | null;
          phone?: string | null;
          pickup_location?: string | null;
          relationship?: string | null;
          side?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "guests_event_id_fkey";
            columns: ["event_id"];
            isOneToOne: false;
            referencedRelation: "events";
            referencedColumns: ["id"];
          },
        ];
      };
      notification_preferences: {
        Row: {
          category: string;
          enabled: boolean;
          event_id: string;
          updated_at: string;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          category: string;
          enabled: boolean;
          event_id: string;
          updated_at?: string;
          user_id: string;
        };
        Update: {
          category?: string;
          enabled?: boolean;
          event_id?: string;
          updated_at?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "notification_preferences_event_id_fkey";
            columns: ["event_id"];
            isOneToOne: false;
            referencedRelation: "events";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "notification_preferences_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
        ];
      };
      notification_read_state: {
        Row: {
          event_id: string;
          notice_id: string;
          read_at: string;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          event_id: string;
          notice_id: string;
          read_at?: string;
          user_id: string;
        };
        Update: {
          event_id?: string;
          notice_id?: string;
          read_at?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "notification_read_state_event_id_fkey";
            columns: ["event_id"];
            isOneToOne: false;
            referencedRelation: "events";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "notification_read_state_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
        ];
      };
      profiles: {
        Row: {
          created_at: string;
          email: string;
          full_name: string | null;
          id: string;
          invited_by: string | null;
          is_active: boolean;
          last_login: string | null;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          email: string;
          full_name?: string | null;
          id: string;
          invited_by?: string | null;
          is_active?: boolean;
          last_login?: string | null;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          email?: string;
          full_name?: string | null;
          id?: string;
          invited_by?: string | null;
          is_active?: boolean;
          last_login?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "profiles_invited_by_fkey";
            columns: ["invited_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
        ];
      };
      rsvp_campaign_drafts: {
        Row: {
          draft: NonNullable<Json>;
          event_id: string;
          updated_at: string;
          version: number;
        };
        ComputedFields: never;
        Insert: {
          draft: NonNullable<Json>;
          event_id: string;
          updated_at?: string;
          version?: number;
        };
        Update: {
          draft?: NonNullable<Json>;
          event_id?: string;
          updated_at?: string;
          version?: number;
        };
        Relationships: [
          {
            foreignKeyName: "rsvp_campaign_drafts_event_id_fkey";
            columns: ["event_id"];
            isOneToOne: true;
            referencedRelation: "events";
            referencedColumns: ["id"];
          },
        ];
      };
      seating_assignments: {
        Row: {
          event_id: string;
          guest_count: number;
          guest_id: string;
          id: string;
          layout_id: string;
          member_id: string | null;
          seat_number: number | null;
          table_id: string;
        };
        ComputedFields: never;
        Insert: {
          event_id: string;
          guest_count: number;
          guest_id: string;
          id: string;
          layout_id: string;
          member_id?: string | null;
          seat_number?: number | null;
          table_id: string;
        };
        Update: {
          event_id?: string;
          guest_count?: number;
          guest_id?: string;
          id?: string;
          layout_id?: string;
          member_id?: string | null;
          seat_number?: number | null;
          table_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "seating_assignment_guest_fk";
            columns: ["event_id", "guest_id"];
            isOneToOne: false;
            referencedRelation: "guests";
            referencedColumns: ["event_id", "id"];
          },
          {
            foreignKeyName: "seating_assignment_layout_event_fk";
            columns: ["event_id", "layout_id"];
            isOneToOne: false;
            referencedRelation: "seating_layouts";
            referencedColumns: ["event_id", "id"];
          },
          {
            foreignKeyName: "seating_assignment_member_fk";
            columns: ["guest_id", "member_id"];
            isOneToOne: false;
            referencedRelation: "guest_members";
            referencedColumns: ["guest_id", "id"];
          },
          {
            foreignKeyName: "seating_assignment_table_fk";
            columns: ["layout_id", "table_id"];
            isOneToOne: false;
            referencedRelation: "seating_tables";
            referencedColumns: ["layout_id", "id"];
          },
        ];
      };
      seating_layouts: {
        Row: {
          created_at: string;
          event_id: string;
          hall_length_m: number;
          hall_shape: string;
          hall_unit: string;
          hall_width_m: number;
          id: string;
          is_active: boolean;
          name: string;
          updated_at: string;
          version: number;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          event_id: string;
          hall_length_m?: number;
          hall_shape?: string;
          hall_unit?: string;
          hall_width_m?: number;
          id?: string;
          is_active?: boolean;
          name: string;
          updated_at?: string;
          version?: number;
        };
        Update: {
          created_at?: string;
          event_id?: string;
          hall_length_m?: number;
          hall_shape?: string;
          hall_unit?: string;
          hall_width_m?: number;
          id?: string;
          is_active?: boolean;
          name?: string;
          updated_at?: string;
          version?: number;
        };
        Relationships: [
          {
            foreignKeyName: "seating_layouts_event_id_fkey";
            columns: ["event_id"];
            isOneToOne: false;
            referencedRelation: "events";
            referencedColumns: ["id"];
          },
        ];
      };
      seating_objects: {
        Row: {
          height: number;
          id: string;
          kind: string;
          label: string;
          layout_id: string;
          locked: boolean;
          rotation: number;
          width: number;
          x: number;
          y: number;
        };
        ComputedFields: never;
        Insert: {
          height: number;
          id: string;
          kind: string;
          label?: string;
          layout_id: string;
          locked?: boolean;
          rotation: number;
          width: number;
          x: number;
          y: number;
        };
        Update: {
          height?: number;
          id?: string;
          kind?: string;
          label?: string;
          layout_id?: string;
          locked?: boolean;
          rotation?: number;
          width?: number;
          x?: number;
          y?: number;
        };
        Relationships: [
          {
            foreignKeyName: "seating_objects_layout_id_fkey";
            columns: ["layout_id"];
            isOneToOne: false;
            referencedRelation: "seating_layouts";
            referencedColumns: ["id"];
          },
        ];
      };
      seating_tables: {
        Row: {
          capacity: number;
          depth_m: number | null;
          id: string;
          layout_id: string;
          locked: boolean;
          name: string;
          notes: string | null;
          rotation: number;
          seats_by_side: Json | null;
          shape: string;
          table_number: number;
          width_m: number | null;
          x: number;
          y: number;
          zone: string | null;
        };
        ComputedFields: never;
        Insert: {
          capacity: number;
          depth_m?: number | null;
          id: string;
          layout_id: string;
          locked?: boolean;
          name?: string;
          notes?: string | null;
          rotation: number;
          seats_by_side?: Json | null;
          shape: string;
          table_number: number;
          width_m?: number | null;
          x: number;
          y: number;
          zone?: string | null;
        };
        Update: {
          capacity?: number;
          depth_m?: number | null;
          id?: string;
          layout_id?: string;
          locked?: boolean;
          name?: string;
          notes?: string | null;
          rotation?: number;
          seats_by_side?: Json | null;
          shape?: string;
          table_number?: number;
          width_m?: number | null;
          x?: number;
          y?: number;
          zone?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "seating_tables_layout_id_fkey";
            columns: ["layout_id"];
            isOneToOne: false;
            referencedRelation: "seating_layouts";
            referencedColumns: ["id"];
          },
        ];
      };
      subscription_events: {
        Row: {
          action: string;
          actor_id: string | null;
          created_at: string;
          details: NonNullable<Json>;
          event_id: string;
          id: string;
        };
        ComputedFields: never;
        Insert: {
          action: string;
          actor_id?: string | null;
          created_at?: string;
          details?: NonNullable<Json>;
          event_id: string;
          id?: string;
        };
        Update: {
          action?: string;
          actor_id?: string | null;
          created_at?: string;
          details?: NonNullable<Json>;
          event_id?: string;
          id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "subscription_events_event_id_fkey";
            columns: ["event_id"];
            isOneToOne: false;
            referencedRelation: "events";
            referencedColumns: ["id"];
          },
        ];
      };
      subscriptions: {
        Row: {
          created_at: string;
          currency: string;
          event_id: string;
          id: string;
          payment_reference: string | null;
          plan: string;
          premium_expires_at: string | null;
          premium_started_at: string | null;
          price_paid: number | null;
          trial_expires_at: string;
          trial_started_at: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          currency?: string;
          event_id: string;
          id?: string;
          payment_reference?: string | null;
          plan?: string;
          premium_expires_at?: string | null;
          premium_started_at?: string | null;
          price_paid?: number | null;
          trial_expires_at?: string;
          trial_started_at?: string;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          currency?: string;
          event_id?: string;
          id?: string;
          payment_reference?: string | null;
          plan?: string;
          premium_expires_at?: string | null;
          premium_started_at?: string | null;
          price_paid?: number | null;
          trial_expires_at?: string;
          trial_started_at?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "subscriptions_event_id_fkey";
            columns: ["event_id"];
            isOneToOne: true;
            referencedRelation: "events";
            referencedColumns: ["id"];
          },
        ];
      };
      transport_assignments: {
        Row: {
          event_id: string;
          guest_id: string;
          route_id: string;
        };
        ComputedFields: never;
        Insert: {
          event_id: string;
          guest_id: string;
          route_id: string;
        };
        Update: {
          event_id?: string;
          guest_id?: string;
          route_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "transport_assignments_guest_fk";
            columns: ["event_id", "guest_id"];
            isOneToOne: true;
            referencedRelation: "guests";
            referencedColumns: ["event_id", "id"];
          },
          {
            foreignKeyName: "transport_assignments_route_fk";
            columns: ["event_id", "route_id"];
            isOneToOne: false;
            referencedRelation: "transport_routes";
            referencedColumns: ["event_id", "id"];
          },
        ];
      };
      transport_plans: {
        Row: {
          event_id: string;
          updated_at: string;
          version: number;
        };
        ComputedFields: never;
        Insert: {
          event_id: string;
          updated_at?: string;
          version?: number;
        };
        Update: {
          event_id?: string;
          updated_at?: string;
          version?: number;
        };
        Relationships: [
          {
            foreignKeyName: "transport_plans_event_id_fkey";
            columns: ["event_id"];
            isOneToOne: true;
            referencedRelation: "events";
            referencedColumns: ["id"];
          },
        ];
      };
      transport_routes: {
        Row: {
          event_id: string;
          id: string;
          label: string;
          pickup_location: string;
          vehicle_id: string | null;
        };
        ComputedFields: never;
        Insert: {
          event_id: string;
          id: string;
          label: string;
          pickup_location: string;
          vehicle_id?: string | null;
        };
        Update: {
          event_id?: string;
          id?: string;
          label?: string;
          pickup_location?: string;
          vehicle_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "transport_routes_event_id_fkey";
            columns: ["event_id"];
            isOneToOne: false;
            referencedRelation: "transport_plans";
            referencedColumns: ["event_id"];
          },
          {
            foreignKeyName: "transport_routes_vehicle_fk";
            columns: ["event_id", "vehicle_id"];
            isOneToOne: false;
            referencedRelation: "transport_vehicles";
            referencedColumns: ["event_id", "id"];
          },
        ];
      };
      transport_vehicles: {
        Row: {
          capacity: number;
          event_id: string;
          id: string;
          label: string;
        };
        ComputedFields: never;
        Insert: {
          capacity: number;
          event_id: string;
          id: string;
          label: string;
        };
        Update: {
          capacity?: number;
          event_id?: string;
          id?: string;
          label?: string;
        };
        Relationships: [
          {
            foreignKeyName: "transport_vehicles_event_id_fkey";
            columns: ["event_id"];
            isOneToOne: false;
            referencedRelation: "transport_plans";
            referencedColumns: ["event_id"];
          },
        ];
      };
      user_roles: {
        Row: {
          created_at: string;
          id: string;
          role: Database["public"]["Enums"]["app_role"];
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          id?: string;
          role: Database["public"]["Enums"]["app_role"];
          user_id: string;
        };
        Update: {
          created_at?: string;
          id?: string;
          role?: Database["public"]["Enums"]["app_role"];
          user_id?: string;
        };
        Relationships: [];
      };
      vendor_events: {
        Row: {
          action: Database["public"]["Enums"]["vendor_event_action"];
          actor_user_id: string | null;
          created_at: string;
          details: NonNullable<Json>;
          event_id: string;
          id: string;
          vendor_id: string;
        };
        ComputedFields: never;
        Insert: {
          action: Database["public"]["Enums"]["vendor_event_action"];
          actor_user_id?: string | null;
          created_at?: string;
          details?: NonNullable<Json>;
          event_id: string;
          id?: string;
          vendor_id: string;
        };
        Update: {
          action?: Database["public"]["Enums"]["vendor_event_action"];
          actor_user_id?: string | null;
          created_at?: string;
          details?: NonNullable<Json>;
          event_id?: string;
          id?: string;
          vendor_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "vendor_events_event_id_fkey";
            columns: ["event_id"];
            isOneToOne: false;
            referencedRelation: "events";
            referencedColumns: ["id"];
          },
        ];
      };
      vendors: {
        Row: {
          business_name: string;
          category: string;
          contact_name: string | null;
          created_at: string;
          email: string | null;
          event_id: string;
          id: string;
          initial_quote: number | null;
          instagram: string | null;
          is_required: boolean;
          notes: string | null;
          phone: string | null;
          status: Database["public"]["Enums"]["vendor_status"];
          updated_at: string;
          website: string | null;
          whatsapp_phone: string | null;
        };
        ComputedFields: never;
        Insert: {
          business_name: string;
          category: string;
          contact_name?: string | null;
          created_at?: string;
          email?: string | null;
          event_id: string;
          id?: string;
          initial_quote?: number | null;
          instagram?: string | null;
          is_required?: boolean;
          notes?: string | null;
          phone?: string | null;
          status?: Database["public"]["Enums"]["vendor_status"];
          updated_at?: string;
          website?: string | null;
          whatsapp_phone?: string | null;
        };
        Update: {
          business_name?: string;
          category?: string;
          contact_name?: string | null;
          created_at?: string;
          email?: string | null;
          event_id?: string;
          id?: string;
          initial_quote?: number | null;
          instagram?: string | null;
          is_required?: boolean;
          notes?: string | null;
          phone?: string | null;
          status?: Database["public"]["Enums"]["vendor_status"];
          updated_at?: string;
          website?: string | null;
          whatsapp_phone?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "vendors_event_id_fkey";
            columns: ["event_id"];
            isOneToOne: false;
            referencedRelation: "events";
            referencedColumns: ["id"];
          },
        ];
      };
      workspace_permission_events: {
        Row: {
          action: Database["public"]["Enums"]["workspace_permission_action"];
          actor_id: string | null;
          created_at: string;
          details: NonNullable<Json>;
          event_id: string;
          id: string;
          invitation_id: string | null;
          subject_user_id: string | null;
        };
        ComputedFields: never;
        Insert: {
          action: Database["public"]["Enums"]["workspace_permission_action"];
          actor_id?: string | null;
          created_at?: string;
          details?: NonNullable<Json>;
          event_id: string;
          id?: string;
          invitation_id?: string | null;
          subject_user_id?: string | null;
        };
        Update: {
          action?: Database["public"]["Enums"]["workspace_permission_action"];
          actor_id?: string | null;
          created_at?: string;
          details?: NonNullable<Json>;
          event_id?: string;
          id?: string;
          invitation_id?: string | null;
          subject_user_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "workspace_permission_events_actor_id_fkey";
            columns: ["actor_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "workspace_permission_events_event_id_fkey";
            columns: ["event_id"];
            isOneToOne: false;
            referencedRelation: "events";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "workspace_permission_events_invitation_id_fkey";
            columns: ["invitation_id"];
            isOneToOne: false;
            referencedRelation: "event_invitations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "workspace_permission_events_subject_user_id_fkey";
            columns: ["subject_user_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
        ];
      };
      workspace_tasks: {
        Row: {
          assignee_user_id: string | null;
          category: string;
          created_at: string;
          due_date: string | null;
          event_id: string;
          id: string;
          payment_id: string | null;
          priority: string;
          status: string;
          template_key: string | null;
          title: string;
          updated_at: string;
          vendor_id: string | null;
          version: number;
        };
        ComputedFields: never;
        Insert: {
          assignee_user_id?: string | null;
          category?: string;
          created_at?: string;
          due_date?: string | null;
          event_id: string;
          id: string;
          payment_id?: string | null;
          priority?: string;
          status?: string;
          template_key?: string | null;
          title: string;
          updated_at?: string;
          vendor_id?: string | null;
          version?: number;
        };
        Update: {
          assignee_user_id?: string | null;
          category?: string;
          created_at?: string;
          due_date?: string | null;
          event_id?: string;
          id?: string;
          payment_id?: string | null;
          priority?: string;
          status?: string;
          template_key?: string | null;
          title?: string;
          updated_at?: string;
          vendor_id?: string | null;
          version?: number;
        };
        Relationships: [
          {
            foreignKeyName: "workspace_tasks_assignee_user_id_fkey";
            columns: ["assignee_user_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "workspace_tasks_event_id_fkey";
            columns: ["event_id"];
            isOneToOne: false;
            referencedRelation: "events";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "workspace_tasks_payment_id_fkey";
            columns: ["payment_id"];
            isOneToOne: false;
            referencedRelation: "expense_payments";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "workspace_tasks_vendor_id_fkey";
            columns: ["vendor_id"];
            isOneToOne: false;
            referencedRelation: "vendors";
            referencedColumns: ["id"];
          },
        ];
      };
    };
    Views: {
      [_ in never]: never;
    };
    Functions: {
      accept_event_invitation: {
        Args: { _token: string };
        Returns: {
          event_id: string;
          member_id: string;
          role: Database["public"]["Enums"]["workspace_role"];
        }[];
      };
      activate_seating_layout: {
        Args: { _expected_version: number; _layout_id: string };
        Returns: boolean;
      };
      admin_market_catalog_history: {
        Args: Record<PropertyKey, never>;
        Returns: {
          effective_date: string;
          item_count: number;
          published_at: string;
          revision: number;
          source: string;
          version: string;
        }[];
      };
      admin_publish_market_catalog: {
        Args: { _catalog: Json; _expected_revision: number };
        Returns: number;
      };
      admin_set_subscription: {
        Args: {
          _action: string;
          _custom_expires?: string;
          _event_id: string;
          _months?: number;
          _note?: string;
        };
        Returns: {
          created_at: string;
          currency: string;
          event_id: string;
          id: string;
          payment_reference: string | null;
          plan: string;
          premium_expires_at: string | null;
          premium_started_at: string | null;
          price_paid: number | null;
          trial_expires_at: string;
          trial_started_at: string;
          updated_at: string;
        };
        SetofOptions: {
          from: "*";
          to: "subscriptions";
          isOneToOne: true;
          isSetofReturn: false;
        };
      };
      begin_event_document_delete: {
        Args: { _document_id: string; _event_id: string };
        Returns: {
          id: string;
          object_path: string;
        }[];
      };
      begin_event_document_upload: {
        Args: {
          _category: string;
          _document_id: string;
          _event_id: string;
          _expense_id: string;
          _file_name: string;
          _file_size: number;
          _mime_type: string;
          _note: string;
          _payment_id: string;
          _title: string;
          _vendor_id: string;
        };
        Returns: {
          id: string;
          object_path: string;
          state: string;
        }[];
      };
      begin_seating_background_upload: {
        Args: { _event_id: string; _image_id: string };
        Returns: boolean;
      };
      change_guest_rsvp_link_if_current: {
        Args: { _action: string; _expected: Json; _guest_id: string };
        Returns: {
          active_link_id: string;
          expires_at: string;
          guest_id: string;
          token: string;
        }[];
      };
      complete_document_cleanup: {
        Args: { _object_path: string };
        Returns: boolean;
      };
      create_event_invitation: {
        Args: {
          _email: string;
          _event_id: string;
          _expires_in_days?: number;
          _role: Database["public"]["Enums"]["workspace_role"];
        };
        Returns: {
          expires_at: string;
          invitation_id: string;
          token: string;
        }[];
      };
      create_workspace_guest: {
        Args: {
          _email?: string;
          _event_id: string;
          _full_name: string;
          _group_category?: string;
          _group_size?: number;
          _needs_transport?: boolean;
          _notes?: string;
          _phone?: string;
          _pickup_location?: string;
          _relationship?: string;
          _side?: string;
        };
        Returns: {
          arrived: boolean;
          arrived_count: number;
          can_view_attendance: boolean;
          can_view_gifts: boolean;
          created_at: string;
          email: string;
          event_id: string;
          full_name: string;
          gift_amount: number;
          group_category: string;
          group_size: number;
          id: string;
          needs_transport: boolean;
          notes: string;
          payment_method: string;
          phone: string;
          pickup_location: string;
          relationship: string;
          side: string;
          updated_at: string;
        }[];
      };
      create_workspace_guest_from_contact: {
        Args: {
          _event_id: string;
          _full_name: string;
          _group_category?: string;
          _group_size?: number;
          _phone?: string;
          _request_id: string;
          _side?: string;
        };
        Returns: {
          arrived: boolean;
          arrived_count: number;
          can_view_attendance: boolean;
          can_view_gifts: boolean;
          created_at: string;
          email: string;
          event_id: string;
          full_name: string;
          gift_amount: number;
          group_category: string;
          group_size: number;
          id: string;
          needs_transport: boolean;
          notes: string;
          payment_method: string;
          phone: string;
          pickup_location: string;
          relationship: string;
          side: string;
          updated_at: string;
        }[];
      };
      delete_guest_category: { Args: { _category_id: string }; Returns: number };
      delete_guest_gift: {
        Args: { _event_id: string; _expected_version: number; _gift_id: string };
        Returns: boolean;
      };
      delete_seating_layout: {
        Args: { _expected_version: number; _layout_id: string };
        Returns: boolean;
      };
      delete_workspace_expenses: {
        Args: { _event_id: string; _expenses: Json; _payments: Json };
        Returns: number;
      };
      delete_workspace_guest: { Args: { _guest_id: string }; Returns: boolean };
      delete_workspace_task: {
        Args: { _event_id: string; _expected_version: number; _task_id: string };
        Returns: boolean;
      };
      edit_workspace_task: {
        Args: {
          _assignee_user_id: string;
          _category: string;
          _change_payment: boolean;
          _change_vendor: boolean;
          _due_date: string;
          _event_id: string;
          _expected_version: number;
          _payment_id: string;
          _priority: string;
          _status: string;
          _task_id: string;
          _title: string;
          _vendor_id: string;
        };
        Returns: {
          id: string;
          version: number;
        }[];
      };
      finalize_event_document_delete: {
        Args: { _document_id: string; _event_id: string };
        Returns: boolean;
      };
      finalize_event_document_upload: {
        Args: { _document_id: string; _event_id: string };
        Returns: boolean;
      };
      get_event_gift_balance: {
        Args: { _event_id: string };
        Returns: {
          as_of: string;
          event_id: string;
          future_gifts_agorot: number;
          future_payments_agorot: number;
          paid_agorot: number;
          pending_checks_agorot: number;
          received_agorot: number;
          recorded_agorot: number;
          undated_agorot: number;
        }[];
      };
      get_market_catalog: {
        Args: { _event_id?: string; _revision?: number };
        Returns: {
          catalog: Json;
          published_at: string;
          revision: number;
        }[];
      };
      get_my_invitation_acceptance: {
        Args: { _token: string };
        Returns: {
          event_id: string;
        }[];
      };
      get_public_rsvp: {
        Args: { _token: string };
        Returns: {
          can_submit: boolean;
          confirmed_count: number;
          dietary_notes: string;
          event_name: string;
          expires_at: string;
          group_size: number;
          guest_name: string;
          link_status: string;
          note: string;
          rsvp_collect_dietary: boolean;
          status: Database["public"]["Enums"]["rsvp_status"];
          wedding_date: string;
        }[];
      };
      get_workspace_owner: {
        Args: { _event_id: string };
        Returns: {
          email: string;
          full_name: string;
          owner_id: string;
        }[];
      };
      get_workspace_rsvp_campaign_draft: {
        Args: { _event_id: string };
        Returns: {
          draft: Json;
          updated_at: string;
          version: number;
        }[];
      };
      get_workspace_rsvp_settings: {
        Args: { _event_id: string };
        Returns: {
          rsvp_collect_dietary: boolean;
        }[];
      };
      get_workspace_transport_plan: {
        Args: { _event_id: string };
        Returns: {
          plan: Json;
          updated_at: string;
          version: number;
        }[];
      };
      import_workspace_contacts: {
        Args: { _contacts: Json; _event_id: string };
        Returns: {
          imported_guest_id: string;
          input_index: number;
          outcome: string;
        }[];
      };
      issue_guest_rsvp_link: {
        Args: { _expires_at?: string; _guest_id: string };
        Returns: {
          expires_at: string;
          guest_id: string;
          token: string;
        }[];
      };
      list_event_documents: {
        Args: { _event_id: string };
        Returns: {
          can_finalize: boolean;
          category: string;
          created_at: string;
          event_id: string;
          expense_id: string;
          file_name: string;
          file_size: number;
          id: string;
          mime_type: string;
          note: string;
          object_path: string;
          payment_id: string;
          state: string;
          title: string;
          vendor_id: string;
        }[];
      };
      list_guest_gifts: {
        Args: { _event_id: string };
        Returns: {
          amount: number;
          check_due_on: string;
          created_at: string;
          deposit_status: string;
          deposited_on: string;
          event_id: string;
          guest_id: string;
          id: string;
          legacy_slot: boolean;
          member_id: string;
          notes: string;
          payment_method: string;
          received_on: string;
          updated_at: string;
          version: number;
        }[];
      };
      list_guest_rsvp_history: {
        Args: { _guest_id: string };
        Returns: {
          action: string;
          actor_id: string;
          created_at: string;
          details: Json;
          event_id: string;
          guest_id: string;
          id: string;
          new_confirmed_count: number;
          new_status: Database["public"]["Enums"]["rsvp_status"];
          previous_confirmed_count: number;
          previous_status: Database["public"]["Enums"]["rsvp_status"];
          source: string;
        }[];
      };
      list_my_workspace_access: {
        Args: Record<PropertyKey, never>;
        Returns: {
          effective_capabilities: Database["public"]["Enums"]["workspace_capability"][];
          event_id: string;
          event_name: string;
          is_owner: boolean;
          owner_id: string;
          wedding_date: string;
          workspace_role: Database["public"]["Enums"]["workspace_role"];
        }[];
      };
      list_my_workspaces: {
        Args: Record<PropertyKey, never>;
        Returns: {
          event_id: string;
          event_name: string;
          is_owner: boolean;
          owner_id: string;
          wedding_date: string;
          workspace_role: Database["public"]["Enums"]["workspace_role"];
        }[];
      };
      list_pending_document_cleanup: {
        Args: { _limit?: number };
        Returns: {
          object_path: string;
        }[];
      };
      list_pending_event_invitations: {
        Args: { _event_id: string };
        Returns: {
          created_at: string;
          created_by: string;
          email: string;
          expires_at: string;
          invitation_id: string;
          role: Database["public"]["Enums"]["workspace_role"];
          status: Database["public"]["Enums"]["workspace_invitation_status"];
        }[];
      };
      list_seating_layouts: {
        Args: { _event_id: string };
        Returns: {
          event_id: string;
          id: string;
          is_active: boolean;
          name: string;
          plan: Json;
          updated_at: string;
          version: number;
        }[];
      };
      list_workspace_guest_members: {
        Args: { _event_id: string };
        Returns: {
          accessibility_notes: string;
          age_group: string;
          created_at: string;
          dietary_notes: string;
          full_name: string;
          guest_id: string;
          id: string;
          meal_preference: string;
          position: number;
          updated_at: string;
        }[];
      };
      list_workspace_guest_recipient_names: {
        Args: { _event_id: string };
        Returns: {
          first_name: string;
          guest_id: string;
          phone_snapshot: string;
        }[];
      };
      list_workspace_guests: {
        Args: { _event_id: string };
        Returns: {
          arrived: boolean;
          arrived_count: number;
          can_view_attendance: boolean;
          can_view_gifts: boolean;
          created_at: string;
          email: string;
          event_id: string;
          full_name: string;
          gift_amount: number;
          group_category: string;
          group_size: number;
          id: string;
          needs_transport: boolean;
          notes: string;
          payment_method: string;
          phone: string;
          pickup_location: string;
          relationship: string;
          side: string;
          updated_at: string;
        }[];
      };
      list_workspace_members: {
        Args: { _event_id: string };
        Returns: {
          created_at: string;
          email: string;
          full_name: string;
          member_id: string;
          role: Database["public"]["Enums"]["workspace_role"];
          user_id: string;
        }[];
      };
      list_workspace_rsvp_link_reply_ids: {
        Args: { _event_id: string };
        Returns: string[];
      };
      list_workspace_rsvps: {
        Args: { _event_id: string };
        Returns: {
          confirmed_count: number;
          dietary_notes: string;
          group_size: number;
          guest_email: string;
          guest_id: string;
          guest_name: string;
          guest_phone: string;
          last_contact_at: string;
          last_reminder_at: string;
          link_active: boolean;
          link_expires_at: string;
          link_last_used_at: string;
          link_revoked_at: string;
          note: string;
          responded_at: string;
          sent_at: string;
          status: Database["public"]["Enums"]["rsvp_status"];
          updated_at: string;
        }[];
      };
      list_workspace_rsvps_with_link_id: {
        Args: { _event_id: string };
        Returns: {
          active_link_id: string;
          confirmed_count: number;
          dietary_notes: string;
          group_size: number;
          guest_email: string;
          guest_id: string;
          guest_name: string;
          guest_phone: string;
          last_contact_at: string;
          last_reminder_at: string;
          link_active: boolean;
          link_expires_at: string;
          link_last_used_at: string;
          link_revoked_at: string;
          note: string;
          responded_at: string;
          sent_at: string;
          status: Database["public"]["Enums"]["rsvp_status"];
          updated_at: string;
        }[];
      };
      list_workspace_tasks: {
        Args: { _event_id: string };
        Returns: {
          assignee_user_id: string;
          category: string;
          created_at: string;
          due_date: string;
          event_id: string;
          id: string;
          payment_id: string;
          priority: string;
          status: string;
          template_key: string;
          title: string;
          updated_at: string;
          vendor_id: string;
          version: number;
        }[];
      };
      mark_guest_rsvp_contact: {
        Args: { _contact_type?: string; _guest_id: string };
        Returns: {
          guest_id: string;
          last_contact_at: string;
          last_reminder_at: string;
          updated_at: string;
        }[];
      };
      record_document_cleanup_failure: {
        Args: { _object_path: string };
        Returns: undefined;
      };
      reissue_event_invitation: {
        Args: { _invitation_id: string };
        Returns: {
          expires_at: string;
          invitation_id: string;
          token: string;
        }[];
      };
      remove_event_member: { Args: { _member_id: string }; Returns: boolean };
      rename_guest_category: {
        Args: { _category_id: string; _name: string };
        Returns: {
          color: string;
          event_id: string;
          id: string;
          name: string;
          sort_order: number;
        }[];
      };
      reorder_guest_categories: {
        Args: { _event_id: string; _ordered_ids: string[] };
        Returns: number;
      };
      revoke_event_invitation: {
        Args: { _invitation_id: string };
        Returns: boolean;
      };
      revoke_guest_rsvp_link: { Args: { _guest_id: string }; Returns: boolean };
      save_guest_gift: {
        Args: {
          _amount: number;
          _check_due_on: string;
          _deposit_status: string;
          _deposited_on: string;
          _event_id: string;
          _expected_version: number;
          _gift_id: string;
          _guest_id: string;
          _member_id: string;
          _notes: string;
          _payment_method: string;
          _received_on: string;
        };
        Returns: {
          id: string;
          version: number;
        }[];
      };
      save_seating_layout: {
        Args: {
          _activate?: boolean;
          _event_id: string;
          _expected_version: number;
          _layout_id: string;
          _name: string;
          _plan: Json;
        };
        Returns: {
          id: string;
          version: number;
        }[];
      };
      save_workspace_guest_details: {
        Args: {
          _email?: string;
          _event_id: string;
          _expected_updated_at: string;
          _full_name: string;
          _group_category?: string;
          _group_size: number;
          _guest_id: string;
          _needs_transport?: boolean;
          _notes?: string;
          _phone?: string;
          _pickup_location?: string;
          _relationship?: string;
          _side?: string;
        };
        Returns: {
          arrived: boolean;
          arrived_count: number;
          can_view_attendance: boolean;
          can_view_gifts: boolean;
          created_at: string;
          email: string;
          event_id: string;
          full_name: string;
          gift_amount: number;
          group_category: string;
          group_size: number;
          id: string;
          needs_transport: boolean;
          notes: string;
          payment_method: string;
          phone: string;
          pickup_location: string;
          relationship: string;
          side: string;
          updated_at: string;
        }[];
      };
      save_workspace_recipient_names: {
        Args: { _changes: Json; _event_id: string };
        Returns: number;
      };
      save_workspace_rsvp_campaign_draft: {
        Args: { _draft: Json; _event_id: string; _expected_version: number };
        Returns: {
          updated_at: string;
          version: number;
        }[];
      };
      save_workspace_task: {
        Args: {
          _assignee_user_id: string;
          _category: string;
          _due_date: string;
          _event_id: string;
          _expected_version: number;
          _payment_id: string;
          _priority: string;
          _status: string;
          _task_id: string;
          _template_key: string;
          _title: string;
          _vendor_id: string;
        };
        Returns: {
          id: string;
          version: number;
        }[];
      };
      save_workspace_transport_plan: {
        Args: { _event_id: string; _expected_version: number; _plan: Json };
        Returns: {
          updated_at: string;
          version: number;
        }[];
      };
      set_guest_rsvp_state: {
        Args: {
          _confirmed_count?: number;
          _dietary_notes?: string;
          _guest_id: string;
          _note?: string;
          _status: Database["public"]["Enums"]["rsvp_status"];
        };
        Returns: {
          confirmed_count: number;
          dietary_notes: string;
          guest_id: string;
          note: string;
          responded_at: string;
          status: Database["public"]["Enums"]["rsvp_status"];
          updated_at: string;
        }[];
      };
      set_guest_rsvp_state_if_current: {
        Args: {
          _confirmed_count?: number;
          _dietary_notes?: string;
          _expected: Json;
          _guest_id: string;
          _note?: string;
          _status: Database["public"]["Enums"]["rsvp_status"];
        };
        Returns: {
          guest_id: string;
        }[];
      };
      set_workspace_guest_reception: {
        Args: {
          _arrived_count?: number;
          _event_id: string;
          _expected_updated_at: string;
          _gift_amount?: number;
          _guest_id: string;
          _payment_method?: string;
        };
        Returns: {
          arrived: boolean;
          arrived_count: number;
          can_view_attendance: boolean;
          can_view_gifts: boolean;
          created_at: string;
          email: string;
          event_id: string;
          full_name: string;
          gift_amount: number;
          group_category: string;
          group_size: number;
          id: string;
          needs_transport: boolean;
          notes: string;
          payment_method: string;
          phone: string;
          pickup_location: string;
          relationship: string;
          side: string;
          updated_at: string;
        }[];
      };
      set_workspace_guest_recipient_name: {
        Args: {
          _event_id: string;
          _expected_phone: string;
          _first_name: string;
          _guest_id: string;
        };
        Returns: {
          first_name: string;
          guest_id: string;
          phone_snapshot: string;
        }[];
      };
      set_workspace_rsvp_settings: {
        Args: { _event_id: string; _rsvp_collect_dietary: boolean };
        Returns: {
          rsvp_collect_dietary: boolean;
        }[];
      };
      set_workspace_task_status: {
        Args: {
          _event_id: string;
          _expected_version: number;
          _status: string;
          _task_id: string;
        };
        Returns: {
          id: string;
          version: number;
        }[];
      };
      submit_public_rsvp: {
        Args: {
          _confirmed_count: number;
          _dietary_notes?: string;
          _note?: string;
          _token: string;
        };
        Returns: {
          confirmed_count: number;
          message: string;
          responded_at: string;
          status: Database["public"]["Enums"]["rsvp_status"];
        }[];
      };
      submit_public_rsvp_if_current: {
        Args: {
          _confirmed_count: number;
          _dietary_notes?: string;
          _expected: Json;
          _note?: string;
          _token: string;
        };
        Returns: {
          confirmed_count: number;
          dietary_notes: string;
          note: string;
          status: Database["public"]["Enums"]["rsvp_status"];
        }[];
      };
      subscription_status: { Args: { _event_id: string }; Returns: string };
      update_event_member_role: {
        Args: {
          _member_id: string;
          _role: Database["public"]["Enums"]["workspace_role"];
        };
        Returns: boolean;
      };
      update_workspace_guest_attendance: {
        Args: { _arrived: boolean; _arrived_count?: number; _guest_id: string };
        Returns: {
          arrived: boolean;
          arrived_count: number;
          can_view_attendance: boolean;
          can_view_gifts: boolean;
          created_at: string;
          email: string;
          event_id: string;
          full_name: string;
          gift_amount: number;
          group_category: string;
          group_size: number;
          id: string;
          needs_transport: boolean;
          notes: string;
          payment_method: string;
          phone: string;
          pickup_location: string;
          relationship: string;
          side: string;
          updated_at: string;
        }[];
      };
      update_workspace_guest_details: {
        Args: {
          _email?: string;
          _full_name?: string;
          _group_category?: string;
          _group_size?: number;
          _guest_id: string;
          _needs_transport?: boolean;
          _notes?: string;
          _phone?: string;
          _pickup_location?: string;
          _relationship?: string;
          _side?: string;
        };
        Returns: {
          arrived: boolean;
          arrived_count: number;
          can_view_attendance: boolean;
          can_view_gifts: boolean;
          created_at: string;
          email: string;
          event_id: string;
          full_name: string;
          gift_amount: number;
          group_category: string;
          group_size: number;
          id: string;
          needs_transport: boolean;
          notes: string;
          payment_method: string;
          phone: string;
          pickup_location: string;
          relationship: string;
          side: string;
          updated_at: string;
        }[];
      };
      update_workspace_guest_gift: {
        Args: {
          _gift_amount?: number;
          _guest_id: string;
          _payment_method?: string;
        };
        Returns: {
          arrived: boolean;
          arrived_count: number;
          can_view_attendance: boolean;
          can_view_gifts: boolean;
          created_at: string;
          email: string;
          event_id: string;
          full_name: string;
          gift_amount: number;
          group_category: string;
          group_size: number;
          id: string;
          needs_transport: boolean;
          notes: string;
          payment_method: string;
          phone: string;
          pickup_location: string;
          relationship: string;
          side: string;
          updated_at: string;
        }[];
      };
    };
    Enums: {
      app_role: "admin" | "user";
      rsvp_status:
        | "not_sent"
        | "sent"
        | "awaiting_response"
        | "confirmed"
        | "declined"
        | "partially_confirmed";
      vendor_event_action:
        | "vendor_created"
        | "vendor_updated"
        | "vendor_deleted"
        | "expense_linked"
        | "expense_unlinked";
      vendor_status:
        "interested" | "contacted" | "quote_received" | "negotiating" | "booked" | "cancelled";
      workspace_capability:
        | "workspace_manage"
        | "event_view"
        | "event_edit"
        | "budget_view"
        | "budget_edit"
        | "expenses_view"
        | "expenses_edit"
        | "payments_view"
        | "payments_edit"
        | "vendors_view"
        | "vendors_edit"
        | "guests_view"
        | "guests_edit"
        | "rsvp_view"
        | "rsvp_edit"
        | "seating_view"
        | "seating_edit"
        | "gifts_view"
        | "gifts_edit"
        | "documents_view"
        | "documents_edit"
        | "wedding_day_view"
        | "wedding_day_edit"
        | "tasks_view"
        | "tasks_edit";
      workspace_invitation_status: "pending" | "accepted" | "revoked" | "expired";
      workspace_permission_action:
        | "invitation_created"
        | "invitation_reissued"
        | "invitation_revoked"
        | "invitation_accepted"
        | "member_role_changed"
        | "member_removed";
      workspace_role: "editor" | "viewer" | "guest_manager" | "event_manager";
    };
    CompositeTypes: {
      [_ in never]: never;
    };
  };
};

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">;

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">];

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R;
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] & DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R;
      }
      ? R
      : never
    : never;

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    keyof DefaultSchema["Tables"] | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I;
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I;
      }
      ? I
      : never
    : never;

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    keyof DefaultSchema["Tables"] | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U;
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U;
      }
      ? U
      : never
    : never;

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    keyof DefaultSchema["Enums"] | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never;

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    keyof DefaultSchema["CompositeTypes"] | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never;

export const Constants = {
  public: {
    Enums: {
      app_role: ["admin", "user"],
      rsvp_status: [
        "not_sent",
        "sent",
        "awaiting_response",
        "confirmed",
        "declined",
        "partially_confirmed",
      ],
      vendor_event_action: [
        "vendor_created",
        "vendor_updated",
        "vendor_deleted",
        "expense_linked",
        "expense_unlinked",
      ],
      vendor_status: [
        "interested",
        "contacted",
        "quote_received",
        "negotiating",
        "booked",
        "cancelled",
      ],
      workspace_capability: [
        "workspace_manage",
        "event_view",
        "event_edit",
        "budget_view",
        "budget_edit",
        "expenses_view",
        "expenses_edit",
        "payments_view",
        "payments_edit",
        "vendors_view",
        "vendors_edit",
        "guests_view",
        "guests_edit",
        "rsvp_view",
        "rsvp_edit",
        "seating_view",
        "seating_edit",
        "gifts_view",
        "gifts_edit",
        "documents_view",
        "documents_edit",
        "wedding_day_view",
        "wedding_day_edit",
        "tasks_view",
        "tasks_edit",
      ],
      workspace_invitation_status: ["pending", "accepted", "revoked", "expired"],
      workspace_permission_action: [
        "invitation_created",
        "invitation_reissued",
        "invitation_revoked",
        "invitation_accepted",
        "member_role_changed",
        "member_removed",
      ],
      workspace_role: ["editor", "viewer", "guest_manager", "event_manager"],
    },
  },
} as const;
