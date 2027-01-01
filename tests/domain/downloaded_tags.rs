//! Download reservations check confirmed state before advancing the sequence.
use super::{
    Command, ContractError, ItemId, LibraryState, Lifecycle, MembershipId, MutationIdentity,
    ReplicaBinding, Result, TagId, identity, item, local,
};
use openpaper_core::{ids::PayloadHash, library::ConfirmedProjection, wire::ChangeBatchV1};
use serde_json::json;

type FixtureResult<T> = std::result::Result<T, Box<dyn std::error::Error>>;

struct Replica {
    state: LibraryState,
    confirmed: ConfirmedProjection,
}

impl Replica {
    fn new(effects: &[Command]) -> FixtureResult<Self> {
        let identity = identity()?;
        let binding = ReplicaBinding {
            local: local()?,
            remote: identity.destination,
            epoch: identity.epoch,
            device: identity.device,
            incarnation: identity.incarnation,
            last_sequence: 0,
        };
        let mut state = LibraryState::new(binding.local);
        state.bind(binding.clone())?;
        let mut confirmed = ConfirmedProjection::new(binding.local, binding.clone())?;
        let mut changes = Vec::new();
        for (position, command) in (1..).zip(effects) {
            changes.push(json!({
                "position":position, "effect":command, "versions":[],
                "outcome":{
                    "operation":format!("operation:550e8400-e29b-41d4-a716-{position:012}"),
                    "payload_hash":PayloadHash::of(&serde_json::to_vec(command)?),
                    "result":"Accepted"
                }
            }));
        }
        let batch: ChangeBatchV1 = serde_json::from_value(json!({
            "version":"v1","library":binding.remote.library,"epoch":binding.epoch,
            "cursor":"next","high_water":changes.len(),"changes":changes
        }))?;
        confirmed.apply_effective_changes(&binding.remote, &batch)?;
        Ok(Self { state, confirmed })
    }

    fn reject(
        &mut self,
        command: &Command,
        identity: MutationIdentity,
        error: ContractError,
    ) -> Result {
        let before = self.state.snapshot()?;
        let source = self.confirmed.snapshot()?;
        assert_eq!(
            self.state
                .reserve_downloaded_tag(command, identity, &self.confirmed),
            Err(error),
            "{command:?}"
        );
        assert_eq!(self.state.snapshot()?, before);
        assert_eq!(self.confirmed.snapshot()?, source);
        Ok(())
    }

    fn reserve_once(&mut self, command: &Command, identity: &MutationIdentity) -> Result {
        let source = self.confirmed.snapshot()?;
        let revision = self.state.revision();
        let receipt =
            self.state
                .reserve_downloaded_tag(command, identity.clone(), &self.confirmed)?;
        let mutation = receipt.mutation().ok_or("missing tag mutation")?;
        assert_eq!(mutation.command, *command);
        assert_eq!(mutation.identity, *identity);
        assert_eq!(receipt.revision, revision + 1);
        assert_eq!(self.state.revision(), receipt.revision);
        assert_eq!(
            self.state
                .binding()
                .ok_or("missing authoring binding")?
                .last_sequence,
            identity.sequence
        );
        let reserved = self.state.snapshot()?;
        assert_eq!(
            self.state
                .reserve_downloaded_tag(command, identity.clone(), &self.confirmed)?,
            receipt
        );
        assert_eq!(self.state.snapshot()?, reserved);
        assert_eq!(self.confirmed.snapshot()?, source);
        Ok(())
    }
}

fn membership(n: u32) -> std::result::Result<MembershipId, openpaper_core::ids::InvalidId> {
    format!("membership:550e8400-e29b-41d4-a716-{n:012x}").parse()
}

const fn add(item: ItemId, tag: TagId, membership: MembershipId) -> Command {
    Command::AddTag {
        item,
        tag,
        membership,
    }
}

fn remove(item: ItemId, tag: TagId, ids: &[MembershipId]) -> FixtureResult<Command> {
    Ok(Command::RemoveTag {
        item,
        tag,
        observed: ids.to_vec().try_into()?,
    })
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn reserves_tag_creation_and_additions_on_inbox_and_archived_items() -> Result {
    let inbox = item(1)?;
    let archived = item(2)?;
    let tag = "tag:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let new_tag = "tag:550e8400-e29b-41d4-a716-446655440001".parse()?;
    let mut replica = Replica::new(&[
        Command::Add { item: inbox },
        Command::Add { item: archived },
        Command::SetLifecycle {
            items: vec![archived],
            lifecycle: Lifecycle::Archived,
        },
        Command::CreateTag { tag },
    ])?;
    for (sequence, command) in (1..).zip([
        Command::CreateTag { tag: new_tag },
        add(inbox, tag, membership(1)?),
        add(archived, tag, membership(2)?),
    ]) {
        let identity = MutationIdentity {
            sequence,
            operation: format!("operation:550e8400-e29b-41d4-a716-100000{sequence:06}").parse()?,
            ..identity()?
        };
        replica.reserve_once(&command, &identity)?;
    }
    assert!(!replica.state.contains_tag(new_tag));
    assert!(replica.state.order().is_empty());
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn removes_only_the_exact_ordered_set_of_live_additions() -> Result {
    let item = item(1)?;
    let tag = "tag:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let (first, second, other) = (membership(1)?, membership(2)?, membership(3)?);
    let mut replica = Replica::new(&[
        Command::Add { item },
        Command::CreateTag { tag },
        add(item, tag, second),
        add(item, tag, first),
    ])?;
    let id = identity()?;
    for observed in [
        &[][..],
        &[first, first],
        &[second, first],
        &[first],
        &[first, other],
        &[first, second, other],
    ] {
        replica.reject(
            &remove(item, tag, observed)?,
            id.clone(),
            ContractError::InvalidState,
        )?;
    }
    for invalid in [
        Command::Add { item },
        Command::CreateTag { tag },
        add(item, tag, other),
    ] {
        replica.reject(&invalid, id.clone(), ContractError::InvalidState)?;
    }
    replica.reserve_once(&remove(item, tag, &[first, second])?, &id)?;
    assert!(replica.state.order().is_empty());
    assert!(replica.confirmed.state().tagged(item, tag));
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn rejects_unknown_and_trashed_targets_and_spent_memberships() -> Result {
    let live = item(1)?;
    let trash = item(2)?;
    let tag = "tag:550e8400-e29b-41d4-a716-446655440000".parse()?;
    let unknown = "tag:550e8400-e29b-41d4-a716-446655440001".parse()?;
    let (spent, fresh) = (membership(1)?, membership(2)?);
    let mut replica = Replica::new(&[
        Command::Add { item: live },
        Command::Add { item: trash },
        Command::CreateTag { tag },
        add(live, tag, spent),
        remove(live, tag, &[spent])?,
        Command::SetLifecycle {
            items: vec![trash],
            lifecycle: Lifecycle::Trashed,
        },
    ])?;
    let id = identity()?;
    for (target, tag) in [(item(3)?, tag), (trash, tag), (live, unknown)] {
        for command in [add(target, tag, fresh), remove(target, tag, &[fresh])?] {
            replica.reject(&command, id.clone(), ContractError::UnknownEntity)?;
        }
    }
    for command in [add(live, tag, spent), remove(live, tag, &[spent])?] {
        replica.reject(&command, id.clone(), ContractError::InvalidState)?;
    }
    replica.reserve_once(&add(live, tag, fresh), &id)?;
    Ok(())
}

#[cfg_attr(target_arch = "wasm32", wasm_bindgen_test::wasm_bindgen_test)]
#[cfg_attr(not(target_arch = "wasm32"), test)]
fn reserves_only_with_matching_checkpoints_and_the_next_sequence() -> Result {
    let mut replica = Replica::new(&[])?;
    let binding = replica.state.binding().ok_or("missing binding")?.clone();
    let command = Command::CreateTag {
        tag: "tag:550e8400-e29b-41d4-a716-446655440000".parse()?,
    };
    let id = identity()?;
    for foreign in [
        ReplicaBinding {
            local: binding.remote.library,
            ..binding.clone()
        },
        ReplicaBinding {
            epoch: "incarnation:550e8400-e29b-41d4-a716-446655440099".parse()?,
            ..binding
        },
    ] {
        let checkpoint = ConfirmedProjection::new(foreign.local, foreign)?;
        let original = std::mem::replace(&mut replica.confirmed, checkpoint);
        replica.reject(&command, id.clone(), ContractError::ForeignLibrary)?;
        replica.confirmed = original;
    }
    let next = MutationIdentity {
        operation: "operation:550e8400-e29b-41d4-a716-446655440099".parse()?,
        sequence: 2,
        ..id.clone()
    };
    replica.reject(&command, next.clone(), ContractError::InvalidState)?;
    replica.reserve_once(&command, &id)?;
    replica.reject(
        &command,
        MutationIdentity {
            sequence: 1,
            ..next.clone()
        },
        ContractError::InvalidState,
    )?;
    replica.reserve_once(
        &Command::CreateTag {
            tag: "tag:550e8400-e29b-41d4-a716-446655440001".parse()?,
        },
        &next,
    )?;
    Ok(())
}
