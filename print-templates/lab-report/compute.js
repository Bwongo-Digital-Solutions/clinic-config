module.exports = {
  compute: async function ({ context, resolved, data, ValidationError, fhirPath }) {
    if (!context?.patientUUID) {
      throw new ValidationError('patientUUID is required');
    }

    const patient = fhirPath(
      resolved?.patient,
      "Bundle.entry.resource.where(resourceType = 'Patient').first()"
    );

    if (!patient) {
      throw new ValidationError('Patient record was not found');
    }

    const reports = toArray(
      fhirPath(resolved?.reports, "Bundle.entry.resource")
    );

    const observations = toArray(
      fhirPath(resolved?.observations, "Bundle.entry.resource")
    );

    const requests = toArray(
      fhirPath(resolved?.serviceRequests, "Bundle.entry.resource")
    );

    const observationMap = new Map(observations.map(o => [o.id, o]));
    const requestMap = new Map(requests.map(r => [r.id, r]));

    const prepared = reports
      .filter(r => fhirPath(r, 'status') === 'final')
      .map(report => {
        const resultObservations = toArray(
          fhirPath(report, 'result.reference')
        )
          .map(ref => observationMap.get(refId(ref)))
          .filter(o => o && fhirPath(o, 'status') === 'final');

        if (!resultObservations.length) return null;

        const requestIds = toArray(
          fhirPath(report, 'basedOn.reference')
        ).map(refId).filter(Boolean);

        const linkedRequests = requestIds
          .map(id => requestMap.get(id))
          .filter(Boolean);

        const requesterNames = [];
        const externalFacilities = [];
        const requestSources = [];

        linkedRequests.forEach(request => {
          const requesterReference =
            fhirPath(request, 'requester.reference') || '';
          const requesterName =
            fhirPath(request, 'requester.display') || '';

          if (/(^|\/)Organization\//i.test(requesterReference)) {
            if (requesterName) externalFacilities.push(requesterName);
            requestSources.push('External referral');
          } else if (requesterName) {
            requesterNames.push(requesterName);
            requestSources.push('Provider request — facility not specified');
          }
        });

        if (!linkedRequests.length) requestSources.push('Not recorded');

        const testDate =
          fhirPath(report, 'effectiveDateTime') ||
          resultObservations
            .map(o => fhirPath(o, 'effectiveDateTime'))
            .find(Boolean) ||
          '';

        const reportName =
          fhirPath(report, 'code.text') ||
          fhirPath(report, 'code.coding.first().display') ||
          linkedRequests
            .map(r =>
              fhirPath(r, 'code.text') ||
              fhirPath(r, 'code.coding.first().display')
            )
            .find(Boolean) ||
          'Laboratory Test';

        const encounterIds = [
          refId(fhirPath(report, 'encounter.reference')),
          ...linkedRequests.map(request =>
            refId(fhirPath(request, 'encounter.reference'))
          )
        ].filter(Boolean);

        return {
          id: report.id,
          encounterIds: [...new Set(encounterIds)],
          requestIds,
          reportName,
          testDate,
          issued: fhirPath(report, 'issued') || '',
          requesterNames,
          externalFacilities,
          requestSources,
          results: resultObservations.map(o => ({
            ...buildResult(fhirPath, o),
            panel: reportName
          }))
        };
      })
      .filter(Boolean);

    // Build groups using shared encounter or shared ServiceRequest.
    const groups = [];
    const unassigned = new Set(prepared.map((_, index) => index));

    while (unassigned.size) {
      const first = unassigned.values().next().value;
      const groupIndexes = new Set([first]);
      unassigned.delete(first);

      let changed = true;
      while (changed) {
        changed = false;

        for (const candidate of [...unassigned]) {
          const item = prepared[candidate];

          const related = [...groupIndexes].some(index => {
            const existing = prepared[index];

            const sameEncounter = item.encounterIds.some(
              id => existing.encounterIds.includes(id)
            );

            const sameOrder = item.requestIds.some(
              id => existing.requestIds.includes(id)
            );

            return sameEncounter || sameOrder;
          });

          if (related) {
            groupIndexes.add(candidate);
            unassigned.delete(candidate);
            changed = true;
          }
        }
      }

      groups.push([...groupIndexes].map(index => prepared[index]));
    }

    // When a report was selected, print its entire encounter/order group.
    const selectedGroup = data?.reportId
      ? groups.find(group =>
          group.some(report => report.id === data.reportId)
        )
      : null;

    const selectedGroups = data?.reportId
      ? (selectedGroup ? [selectedGroup] : [])
      : groups;

    const consolidatedReports = selectedGroups.map(group => {
      const unique = values => [...new Set(values.filter(Boolean))];

      const testDates = unique(
        group.map(report => formatDate(report.testDate, context.timeZone))
      );

      const issuedDates = unique(
        group.map(report => formatDate(report.issued, context.timeZone))
      );

      const results = group.flatMap(report => report.results);
      const resultGroups = [];

      results.forEach(result => {
        const panel = result.panel || 'Laboratory Results';
        let panelGroup = resultGroups.find(item => item.panel === panel);

        if (!panelGroup) {
          panelGroup = { panel, results: [] };
          resultGroups.push(panelGroup);
        }

        panelGroup.results.push(result);
      });

      return {
        name: unique(group.map(report => report.reportName)).join(' + ') ||
          'Laboratory Report',
        testDate: testDates.join('; '),
        issued: issuedDates.slice(-1)[0] || '',
        requestedBy: unique(
          group.flatMap(report => report.requesterNames)
        ).join('; '),
        requestSource: unique(
          group.flatMap(report => report.requestSources)
        ).join('; ') || 'Not recorded',
        referringFacility: unique(
          group.flatMap(report => report.externalFacilities)
        ).join('; '),
        generatedBy: data?.generatedBy || '',
        results,
        resultGroups
      };
    });

    return {
      patientName:
        fhirPath(patient, 'name.first().text') || '',
      patientId:
        fhirPath(patient, "identifier.where(use = 'official').first().value") || '',
      birthDate: fhirPath(patient, 'birthDate') || '',
      gender: fhirPath(patient, 'gender') || '',
      reports: consolidatedReports
    };
  }
};

function toArray(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function refId(reference) {
  if (!reference) return '';
  return String(reference).split('/').filter(Boolean).pop();
}

function formatDate(value, timeZone) {
  if (!value) return '';
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: timeZone || 'Africa/Kampala',
      day: '2-digit',
      month: 'short',
      year: 'numeric'
    }).format(new Date(value));
  } catch {
    return String(value);
  }
}

function buildResult(fhirPath, observation) {
  const quantity = fhirPath(observation, 'valueQuantity');
  const coded = fhirPath(observation, 'valueCodeableConcept');

  let value = '';

  if (quantity) {
    const number = fhirPath(quantity, 'value');
    const unit = fhirPath(quantity, 'unit');
    value = number == null ? '' : String(number);
    if (unit) value += ` ${unit}`;
  } else {
    value =
      fhirPath(observation, 'valueString') ??
      fhirPath(observation, 'valueInteger') ??
      fhirPath(observation, 'valueBoolean') ??
      fhirPath(coded, 'text') ??
      fhirPath(coded, 'coding.first().display') ??
      '';
  }

  const low = fhirPath(observation, 'referenceRange.first().low.value');
  const high = fhirPath(observation, 'referenceRange.first().high.value');
  const lowUnit = fhirPath(observation, 'referenceRange.first().low.unit');
  const highUnit = fhirPath(observation, 'referenceRange.first().high.unit');
  const rangeText = fhirPath(observation, 'referenceRange.first().text');

  let referenceRange = rangeText || '';
  if (!referenceRange && low != null && high != null) {
    referenceRange = `${low}${lowUnit ? ' ' + lowUnit : ''} – ${high}${highUnit ? ' ' + highUnit : ''}`;
  }

  return {
    name:
      fhirPath(observation, 'code.text') ??
      fhirPath(observation, 'code.coding.first().display') ??
      'Test result',
    value: String(value),
    referenceRange,
    interpretation:
      fhirPath(observation, 'interpretation.first().coding.first().display') ??
      fhirPath(observation, 'interpretation.first().text') ??
      ''
  };
}
