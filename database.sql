create table trips (id text primary key, owner text not null, data jsonb not null);
create table trip_notes (id bigint generated always as identity primary key, trip text not null references trips(id) on delete cascade, data jsonb not null);
alter table trips enable row level security;
alter table trip_notes enable row level security;
grant all on trips, trip_notes to service_role;
