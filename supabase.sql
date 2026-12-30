-- Messagerie : à exécuter une seule fois dans un projet Supabase neuf

-- 1. TABLES
create table public.profils (
  id uuid primary key references auth.users(id) on delete cascade,
  nom_complet text,
  telephone text unique check (telephone ~ '^\+225[0-9]{10}$'),
  photo text not null
);

create table public.contacts (
  proprietaire_id uuid references public.profils(id) on delete cascade,
  contact_id uuid references public.profils(id) on delete cascade,
  nom_affiche text not null,
  primary key (proprietaire_id, contact_id)
);

create table public.conversations (
  id uuid primary key default gen_random_uuid(),
  cree_le timestamptz not null default now()
);

create table public.participants (
  conversation_id uuid references public.conversations(id) on delete cascade,
  utilisateur_id uuid references public.profils(id) on delete cascade,
  rejoint_le timestamptz not null default now(),
  primary key (conversation_id, utilisateur_id)
);

create table public.messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  expediteur_id uuid not null default auth.uid() references public.profils(id) on delete cascade,
  contenu text not null check (char_length(contenu) between 1 and 4000),
  envoye_le timestamptz not null default now(),
  lu boolean not null default false
);

create index on public.messages (conversation_id, envoye_le);
create index on public.participants (utilisateur_id);

-- 2. PROFIL AUTOMATIQUE avec une des 7 sphères
create function public.creer_profil() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profils (id, nom_complet, photo)
  values (new.id, new.raw_user_meta_data->>'full_name',
          'sphere' || (floor(random() * 7)::int + 1) || '.png');
  return new;
end $$;

create trigger apres_inscription after insert on auth.users
for each row execute function public.creer_profil();

-- Comptes déjà existants
insert into public.profils (id, photo)
select id, 'sphere' || (floor(random() * 7)::int + 1) || '.png' from auth.users;

-- 3. FONCTIONS
create function public.est_membre(conv uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.participants
    where conversation_id = conv and utilisateur_id = auth.uid());
$$;

-- Ajoute un contact par numéro et renvoie l'id de la conversation
create function public.demarrer_conversation(numero text, nom text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  moi uuid := auth.uid();
  autre uuid;
  conv uuid;
begin
  if moi is null then raise exception 'Connexion requise'; end if;
  select id into autre from public.profils where telephone = numero;
  if autre is null or autre = moi then raise exception 'Numéro introuvable'; end if;

  insert into public.contacts values (moi, autre, nom)
  on conflict (proprietaire_id, contact_id) do update set nom_affiche = excluded.nom_affiche;

  -- évite deux conversations créées en même temps
  perform pg_advisory_xact_lock(hashtext(least(moi, autre)::text || greatest(moi, autre)::text));

  select a.conversation_id into conv
  from public.participants a
  join public.participants b using (conversation_id)
  where a.utilisateur_id = moi and b.utilisateur_id = autre;

  if conv is null then
    insert into public.conversations default values returning id into conv;
    insert into public.participants (conversation_id, utilisateur_id)
    values (conv, moi), (conv, autre);
  end if;
  return conv;
end $$;

create function public.marquer_lu(conv uuid) returns void
language sql security definer set search_path = '' as $$
  update public.messages set lu = true
  where conversation_id = conv and expediteur_id <> auth.uid()
    and public.est_membre(conv);
$$;

-- 4. DROITS D'ACCÈS
revoke all on public.profils, public.contacts, public.conversations,
  public.participants, public.messages from anon, authenticated;

grant select on public.profils, public.contacts, public.conversations,
  public.participants, public.messages to authenticated;
grant update (nom_complet, telephone) on public.profils to authenticated;
grant update (nom_affiche), delete on public.contacts to authenticated;
grant insert (conversation_id, contenu) on public.messages to authenticated;

revoke execute on function public.creer_profil(), public.est_membre(uuid),
  public.demarrer_conversation(text, text), public.marquer_lu(uuid)
  from public, anon, authenticated;
grant execute on function public.est_membre(uuid),
  public.demarrer_conversation(text, text), public.marquer_lu(uuid) to authenticated;

-- 5. SÉCURITÉ RLS
alter table public.profils enable row level security;
alter table public.contacts enable row level security;
alter table public.conversations enable row level security;
alter table public.participants enable row level security;
alter table public.messages enable row level security;

create policy "voir profils" on public.profils for select to authenticated
using (
  id = auth.uid()
  or exists (select 1 from public.contacts c
             where c.proprietaire_id = auth.uid() and c.contact_id = profils.id)
  or exists (select 1 from public.participants p
             where p.utilisateur_id = profils.id and public.est_membre(p.conversation_id))
);

create policy "modifier mon profil" on public.profils for update to authenticated
using (id = auth.uid()) with check (id = auth.uid());

create policy "mes contacts" on public.contacts for all to authenticated
using (proprietaire_id = auth.uid()) with check (proprietaire_id = auth.uid());

create policy "mes conversations" on public.conversations for select to authenticated
using (public.est_membre(id));

create policy "membres" on public.participants for select to authenticated
using (public.est_membre(conversation_id));

create policy "lire messages" on public.messages for select to authenticated
using (public.est_membre(conversation_id));

create policy "envoyer messages" on public.messages for insert to authenticated
with check (expediteur_id = auth.uid() and public.est_membre(conversation_id));

-- 6. TEMPS RÉEL
alter publication supabase_realtime add table public.messages;

-- 7. PHOTOS
insert into storage.buckets (id, name, public) values ('avatars','avatars',true) on conflict (id) do update set public = true;
grant update (photo) on public.profils to authenticated;

create policy "envoyer ma photo" on storage.objects for insert to authenticated
with check (bucket_id = 'avatars' and (storage.foldername(name))[1] = auth.uid()::text);
